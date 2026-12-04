import { Agent } from "agents";
import {
  LabError, applyInterpretation, approvePlan, createPlan, isActive, shouldRetry,
  type Draft, type Message, type Mode, type Plan, type Run,
  type TestCase, type TestMessage, type TestPayload, type TimelineEvent, type WorkflowParams,
} from "./domain.ts";
import { interpret } from "./model.ts";
import { queueClient } from "./queues.ts";

type TestRun = {
  message: TestMessage;
  status: "pending" | "processed" | "dead-letter" | "unconfirmed";
  deadLetterPayload?: TestPayload;
};
type Lab = {
  draft: Draft;
  plan: Plan | null;
  run: Run | null;
  messages: Message[];
  tests: Partial<Record<TestCase, TestRun>>;
  writeAttempts: Partial<Record<"queue" | "deadLetter", boolean>>;
  injected: boolean;
};
type TestTask = { message: TestMessage; attempt: number };

export class LabAgent extends Agent<Env> {
  private interpreting = false;

  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS lab_state (id INTEGER PRIMARY KEY, data TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS timeline (
      key TEXT PRIMARY KEY, run_id TEXT NOT NULL, label TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS usage (hour INTEGER PRIMARY KEY, turns INTEGER NOT NULL)`;
  }

  private lab(): Lab {
    const row = this.sql<{ data: string }>`SELECT data FROM lab_state WHERE id = 1`[0];
    return row ? JSON.parse(row.data) : {
      draft: {}, plan: null, run: null, messages: [], tests: {}, writeAttempts: {}, injected: false,
    };
  }

  private save(lab: Lab) {
    this.sql`INSERT INTO lab_state VALUES (1, ${JSON.stringify(lab)}) ON CONFLICT(id) DO UPDATE SET data = excluded.data`;
  }

  private append(runId: string, key: string, label: string, detail: string) {
    this.sql`INSERT OR IGNORE INTO timeline VALUES (${key}, ${runId}, ${label}, ${detail}, ${Date.now()})`;
  }

  snapshot() {
    const { messages, draft, plan, run, tests } = this.lab();
    const timeline = run ? this.sql<TimelineEvent>`
      SELECT key, label, detail, at FROM timeline WHERE run_id = ${run.plan.id} ORDER BY rowid
    ` : [];
    return {
      messages, draft, plan, run, timeline,
      tests: Object.fromEntries(Object.entries(tests).map(([scenario, test]) => [scenario, {
        eventId: test.message.eventId, status: test.status, deadLetterPayload: test.deadLetterPayload,
      }])),
    };
  }

  admitChat(limit = 24) {
    const hour = Math.floor(Date.now() / 3_600_000);
    this.sql`DELETE FROM usage WHERE hour < ${hour}`;
    const current = this.sql<{ turns: number }>`SELECT turns FROM usage WHERE hour = ${hour}`[0];
    if ((current?.turns ?? 0) >= limit) return false;
    this.sql`INSERT INTO usage VALUES (${hour}, 1) ON CONFLICT(hour) DO UPDATE SET turns = turns + 1`;
    return true;
  }

  async chat(content: string) {
    if (this.interpreting) return { error: "A reply is already in progress.", status: 409 };
    this.interpreting = true;
    try {
      const lab = this.lab();
      let result: Awaited<ReturnType<typeof interpret>>;
      try {
        result = await interpret(this.env.AI, lab.draft, [...lab.messages.slice(-6), { role: "user", content }]);
      } catch (error) {
        console.error("aero model request failed", error instanceof Error ? error.name : "unknown");
        return { error: "Workers AI could not prepare a reply. Try again.", status: 502 };
      }
      const current = this.lab();
      const interpreted = applyInterpretation(current.draft, result);
      const changed = JSON.stringify(current.draft) !== JSON.stringify(interpreted.draft);
      const repeated = current.plan?.id === current.run?.plan.id && current.run && !isActive(current.run.phase) &&
        !result.unsupported && [result.name, result.retries, result.ttlMinutes].some((field) => field !== null);
      if (changed || repeated) current.plan = interpreted.spec ? createPlan(interpreted.spec, crypto.randomUUID()) : null;
      const reply = result.unsupported || changed || !current.plan ? interpreted.reply : "The current plan is ready to review.";
      current.draft = interpreted.draft;
      current.messages = [
        ...current.messages, { role: "user", content } as const, { role: "assistant", content: reply } as const,
      ].slice(-24);
      this.save(current);
      return { snapshot: this.snapshot() };
    } finally {
      this.interpreting = false;
    }
  }

  async approve(params: WorkflowParams, mode: Mode, injectFault: boolean) {
    const before = this.lab();
    if (before.run?.plan.id === params.runId) {
      if (before.run.phase === "approved") await this.startWorkflow(params);
      return this.snapshot();
    }
    this.checkApproval(before, params.runId);
    // Queue recovery before committing approval. A callback without approval is a no-op.
    await this.schedule(3, "startWorkflow", params);
    const lab = this.lab();
    if (lab.run?.plan.id !== params.runId) {
      this.checkApproval(lab, params.runId);
      lab.run = approvePlan(lab.plan, params.runId, Date.now(), mode, injectFault);
      lab.tests = {};
      lab.writeAttempts = {};
      lab.injected = false;
      this.save(lab);
      this.append(params.runId, `approve:${params.runId}`, "Plan approved", `${mode === "cloudflare" ? "Live Cloudflare" : "Simulation"} run authorised for ${lab.run.plan.ttlMinutes} minutes.`);
    }
    try {
      await this.startWorkflow(params);
    } catch {
      // The persisted scheduler will retry creation using the same Workflow ID.
    }
    return this.snapshot();
  }

  private checkApproval(lab: Lab, runId: string) {
    if (lab.plan?.id !== runId) throw new LabError(409, "This plan has changed. Review the current revision.");
    if (lab.run && (isActive(lab.run.phase) || lab.run.phase === "cleanup_failed")) {
      throw new LabError(409, "Remove or recover the current sandbox first.");
    }
  }

  async startWorkflow(params: WorkflowParams) {
    const run = this.lab().run;
    if (run?.plan.id !== params.runId || run.phase !== "approved") return;
    if (Date.now() >= run.expiresAt) {
      this.updateRun(params.runId, { phase: "failed" }, "Approval expired", "No provisioning started.");
      return;
    }
    try {
      await this.env.SANDBOX.create({ id: params.runId, params });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("(instance.already_exists)")) throw error;
    }
  }

  approvedRun(runId: string) {
    const run = this.lab().run;
    if (run?.plan.id !== runId) throw new LabError(404, "The approved run could not be found.");
    return run;
  }

  updateRun(runId: string, patch: Partial<Pick<Run, "phase" | "queue" | "deadLetter">>, label: string, detail: string) {
    const lab = this.lab();
    if (lab.run?.plan.id !== runId) throw new Error("The run could not be found.");
    Object.assign(lab.run, patch);
    this.save(lab);
    this.append(runId, `${runId}:${label}`, label, detail);
  }

  queueWriteAttempted(runId: string, kind: "queue" | "deadLetter") {
    const lab = this.lab();
    return lab.run?.plan.id === runId && lab.writeAttempts[kind] === true;
  }

  reserveQueue(runId: string, kind: "queue" | "deadLetter") {
    const lab = this.lab();
    if (lab.run?.plan.id !== runId) throw new Error("The run could not be found.");
    lab.writeAttempts[kind] = true;
    this.save(lab);
  }

  takeInjectedFault(runId: string) {
    const lab = this.lab();
    if (lab.run?.plan.id !== runId || !lab.run.injectFault || lab.injected) return false;
    lab.injected = true;
    this.save(lab);
    this.append(runId, `${runId}:test-timeout`, "Provisioning interrupted", "The primary queue write succeeded. A test fault interrupted its response.");
    return true;
  }

  async cleanup(runId: string) {
    const run = this.approvedRun(runId);
    if (run.phase === "ready") {
      const workflow = await this.env.SANDBOX.get(runId);
      await workflow.sendEvent({ type: "cleanup", payload: {} });
      this.append(runId, `${runId}:cleanup-request`, "Cleanup requested", "The Workflow was notified.");
    }
    return this.snapshot();
  }

  async test(params: WorkflowParams, scenario: TestCase) {
    const lab = this.lab();
    const run = lab.run;
    if (run?.plan.id !== params.runId || run.phase !== "ready" || !run.queue || Date.now() >= run.expiresAt) {
      throw new LabError(409, "The sandbox is unavailable for test delivery.");
    }
    if (lab.tests[scenario]) return this.snapshot();
    const eventId = crypto.randomUUID();
    const message: TestMessage = {
      ...params, eventId, scenario,
      payload: { type: "order.created", orderId: `demo-${eventId.slice(0, 8)}` },
    };
    lab.tests[scenario] = { message, status: "pending" };
    this.save(lab);
    this.append(params.runId, `${message.eventId}:queued`, "Test event prepared", `${scenario} · ${message.eventId}`);
    const task = { message, attempt: 1 };
    try {
      if (run.mode === "simulation") {
        await this.schedule(1, "simulateDelivery", task);
      } else {
        await this.schedule(3, "inspectDeadLetter", task);
        await queueClient(this.env).push(run.queue, message);
      }
    } catch {
      this.append(params.runId, `${message.eventId}:publish`, "Publish unconfirmed", "Delivery evidence will still appear here if the event reaches its queue.");
    }
    return this.snapshot();
  }

  delivery(queueName: string, message: TestMessage, attempt: number): "ack" | "retry" {
    const lab = this.lab();
    const test = lab.tests[message.scenario];
    if (lab.run?.plan.id !== message.runId || lab.run.queue?.name !== queueName ||
      lab.run.phase !== "ready" || test?.message.eventId !== message.eventId || test.status === "processed") {
      return "ack";
    }
    const retry = shouldRetry(message.scenario, attempt);
    this.append(message.runId, `${message.eventId}:attempt:${attempt}`,
      retry ? "Delivery failed" : "Consumer processed event", `${message.scenario} · attempt ${attempt} · ${message.eventId}`);
    if (retry) return "retry";
    test.status = "processed";
    this.save(lab);
    return "ack";
  }

  async simulateDelivery({ message, attempt }: TestTask) {
    const run = this.lab().run;
    if (run?.plan.id !== message.runId || run.phase !== "ready" || !run.queue) return;
    if (this.delivery(run.queue.name, message, attempt) === "ack") return;
    if (attempt <= run.plan.retries) {
      await this.schedule(1, "simulateDelivery", { message, attempt: attempt + 1 });
    } else {
      this.finishTest(message, message.payload);
    }
  }

  async inspectDeadLetter({ message, attempt }: TestTask) {
    const lab = this.lab();
    if (lab.run?.plan.id !== message.runId || lab.run.phase !== "ready" || !lab.run.deadLetter ||
      lab.tests[message.scenario]?.status !== "pending") return;
    const payload = await queueClient(this.env).readDeadLetter(lab.run.deadLetter, message.eventId).catch(() => undefined);
    if (payload) {
      this.finishTest(message, payload);
    } else if (attempt < 12) {
      await this.schedule(3, "inspectDeadLetter", { message, attempt: attempt + 1 });
    } else {
      this.finishTest(message);
    }
  }

  private finishTest(message: TestMessage, deadLetterPayload?: TestPayload) {
    const lab = this.lab();
    const test = lab.tests[message.scenario];
    if (lab.run?.plan.id !== message.runId || test?.message.eventId !== message.eventId || test.status !== "pending") return;
    test.status = deadLetterPayload ? "dead-letter" : "unconfirmed";
    test.deadLetterPayload = deadLetterPayload;
    this.save(lab);
    this.append(message.runId, `${message.eventId}:result`, deadLetterPayload ? "Dead-letter event found" : "Delivery unconfirmed",
      `${message.scenario} · ${message.eventId}`);
  }
}
