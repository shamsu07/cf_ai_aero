import { z } from "zod";

export const requestSchema = z.object({
  name: z.string().min(2).max(24).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  retries: z.number().int().min(0).max(3),
  ttlMinutes: z.number().int().min(2).max(120),
});

export const interpretationSchema = z.strictObject({
  name: z.string().max(120).nullable().default(null),
  retries: z.number().finite().nullable().default(null),
  ttlMinutes: z.number().finite().nullable().default(null),
  unsupported: z.boolean().default(false),
});

export type RequestSpec = z.infer<typeof requestSchema>;
export type Interpretation = z.infer<typeof interpretationSchema>;
export type Draft = Partial<RequestSpec>;
export type Mode = "cloudflare" | "simulation";
export type Resource = { id: string; name: string };
export type Phase = "approved" | "provisioning" | "ready" | "cleaning" | "removed" | "failed" | "cleanup_failed";

export type Plan = RequestSpec & {
  id: string;
  queueName: string;
  deadLetterName: string;
};

export type Run = {
  plan: Plan;
  mode: Mode;
  phase: Phase;
  createdAt: number;
  expiresAt: number;
  injectFault: boolean;
  queue?: Resource;
  deadLetter?: Resource;
};

export type TimelineEvent = {
  key: string;
  label: string;
  detail: string;
  at: number;
};

export type Message = { role: "user" | "assistant"; content: string };
export type TestCase = "success" | "retry" | "fail";

const payloadSchema = z.strictObject({
  type: z.literal("order.created"),
  orderId: z.string().regex(/^demo-[a-f0-9]{8}$/),
});

export const testMessageSchema = z.strictObject({
  session: z.string().regex(/^[a-f0-9]{64}$/),
  runId: z.uuid(),
  eventId: z.uuid(),
  scenario: z.enum(["success", "retry", "fail"]),
  payload: payloadSchema,
});

export type TestMessage = z.infer<typeof testMessageSchema>;
export type TestPayload = z.infer<typeof payloadSchema>;
export type WorkflowParams = { session: string; runId: string };

export class LabError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`AERO_${status} ${message}`);
    this.status = status;
  }
}

export function applyInterpretation(draft: Draft, result: Interpretation) {
  const next = { ...draft };
  if (result.unsupported) {
    return { draft: next, reply: "This lab provisions a temporary webhook queue with a fixed test consumer and a dead-letter queue." };
  }
  if (result.name !== null) {
    next.name = result.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  }
  if (result.retries !== null) next.retries = result.retries;
  if (result.ttlMinutes !== null) next.ttlMinutes = result.ttlMinutes;

  const invalid = [
    !requestSchema.shape.name.safeParse(next.name).success && "a name with 2–24 characters",
    !requestSchema.shape.retries.safeParse(next.retries).success && "a retry count from 0 to 3",
    !requestSchema.shape.ttlMinutes.safeParse(next.ttlMinutes).success && "a lifetime from 2 to 120 minutes",
  ].filter(Boolean);

  const parsed = requestSchema.safeParse(next);
  if (!parsed.success) return { draft: next, reply: `I need ${invalid.join(", ")} to prepare the plan.` };
  return { draft: next, spec: parsed.data, reply: "The plan is ready for review. Approve it to start provisioning." };
}

export function createPlan(spec: RequestSpec, id: string): Plan {
  const resourceName = `aero-${spec.name.slice(0, 14)}-${id.replaceAll("-", "")}`;
  return { ...spec, id, queueName: resourceName, deadLetterName: `${resourceName}-dlq` };
}

export function approvePlan(plan: Plan | null, id: string, now: number, mode: Mode, injectFault: boolean): Run {
  if (plan?.id !== id) throw new LabError(409, "This plan has changed. Review the current revision.");
  return { plan, mode, phase: "approved", createdAt: now, expiresAt: now + plan.ttlMinutes * 60_000, injectFault };
}

export function shouldRetry(scenario: TestCase, attempt: number) {
  return scenario === "fail" || (scenario === "retry" && attempt === 1);
}

export function isActive(phase: Phase) {
  return phase === "approved" || phase === "provisioning" || phase === "ready" || phase === "cleaning";
}
