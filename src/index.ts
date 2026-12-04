import { getAgentByName } from "agents";
import { z } from "zod";
import { LabAgent } from "./agent.ts";
import { LabError, testMessageSchema } from "./domain.ts";
import { SandboxWorkflow } from "./workflow.ts";

export { LabAgent, SandboxWorkflow };

const chatSchema = z.strictObject({ message: z.string().trim().min(1).max(600) });
const approvalSchema = z.strictObject({ planId: z.uuid(), live: z.boolean(), injectFault: z.boolean() });
const testSchema = z.strictObject({ runId: z.uuid(), scenario: z.enum(["success", "retry", "fail"]) });
const cleanupSchema = z.strictObject({ runId: z.uuid() });

async function sha256(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function operatorAuthorized(request: Request, env: Env) {
  const credentials = request.headers.get("x-aero-operator");
  if (!credentials || credentials.length > 128 || !env.AERO_OPERATOR_KEY || !env.AERO_QUEUES_TOKEN || !env.AERO_ACCOUNT_ID) {
    return false;
  }
  const [supplied, expected] = await Promise.all([sha256(credentials), sha256(env.AERO_OPERATOR_KEY)]);
  let difference = 0;
  for (let index = 0; index < 64; index += 1) difference |= supplied.charCodeAt(index) ^ expected.charCodeAt(index);
  return difference === 0;
}

async function body<T>(request: Request, schema: z.ZodType<T>) {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new LabError(415, "Send a JSON request.");
  }
  const raw = await request.text();
  if (raw.length > 4096) throw new LabError(413, "Request is too large.");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new LabError(400, "Malformed JSON.");
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new LabError(400, "Invalid request.");
  return parsed.data;
}

function json(data: unknown, status = 200, cookie?: string) {
  const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  if (cookie) headers.set("set-cookie", cookie);
  return Response.json(data, { status, headers });
}

async function route(request: Request, env: Env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
  if (request.method === "POST" && request.headers.has("origin") && request.headers.get("origin") !== url.origin) {
    return json({ error: "Cross-origin requests are forbidden." }, 403);
  }
  const secret = request.headers.get("cookie")?.match(/(?:^|;\s*)aero=([a-f0-9]{64})(?=;|$)/)?.[1];
  const sessionKey = secret ?? crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const session = await sha256(sessionKey);
  const cookie = !secret ? `aero=${sessionKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${url.protocol === "https:" ? "; Secure" : ""}` : undefined;
  const agent = await getAgentByName(env.LAB, session);

  if (path === "/api/lab" && request.method === "GET") {
    return json(await agent.snapshot(), 200, cookie);
  }
  if (request.method !== "POST") return json({ error: "Unknown endpoint." }, 404);
  if (!secret) return json({ error: "Open the lab before sending a request." }, 409, cookie);

  switch (path) {
    case "/api/chat": {
      const { message } = await body(request, chatSchema);
      const ip = request.headers.get("cf-connecting-ip") ?? "local";
      const throttle = await getAgentByName(env.LAB, `limit-${await sha256(ip)}`);
      if (!await throttle.admitChat()) return json({ error: "The chat limit has been reached for this hour." }, 429);
      const result = await agent.chat(message);
      return result.snapshot ? json(result.snapshot) : json({ error: result.error }, result.status);
    }
    case "/api/approve": {
      const { planId, live, injectFault } = await body(request, approvalSchema);
      if (live && !await operatorAuthorized(request, env)) return json({ error: "Live mode requires the operator key." }, 403);
      return json(await agent.approve({ session, runId: planId }, live ? "cloudflare" : "simulation", injectFault));
    }
    case "/api/test": {
      const { runId, scenario } = await body(request, testSchema);
      const run = await agent.approvedRun(runId);
      if (run.mode === "cloudflare" && !await operatorAuthorized(request, env)) return json({ error: "Live mode requires the operator key." }, 403);
      return json(await agent.test({ session, runId }, scenario));
    }
    case "/api/cleanup": {
      const { runId } = await body(request, cleanupSchema);
      return json(await agent.cleanup(runId));
    }
    default:
      return json({ error: "Unknown endpoint." }, 404);
  }
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (error) {
      const known = error instanceof Error && error.message.match(/^AERO_(\d{3}) (.+)$/);
      if (known) return json({ error: known[2] }, Number(known[1]));
      console.error("aero request failed", error instanceof Error ? error.message : "unknown");
      return json({ error: "The lab could not process this request. Try again." }, 500);
    }
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const parsed = testMessageSchema.safeParse(message.body);
      if (!parsed.success) {
        message.ack();
        continue;
      }
      const agent = await getAgentByName(env.LAB, parsed.data.session);
      const outcome = await agent.delivery(batch.queue, parsed.data, message.attempts);
      if (outcome === "retry") message.retry();
      else message.ack();
    }
  },
} satisfies ExportedHandler<Env>;
