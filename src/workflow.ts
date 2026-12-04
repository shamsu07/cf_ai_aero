import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { type Run, type WorkflowParams } from "./domain.ts";
import { queueClient } from "./queues.ts";

const retry = { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } } as const;
type Side = "queue" | "deadLetter";

export class SandboxWorkflow extends WorkflowEntrypoint<Env, WorkflowParams> {
  async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
    const { session, runId } = event.payload;
    const agent = await getAgentByName(this.env.LAB, session);
    const run = await step.do("load approved revision", retry, async () => {
      const approved: Run = await agent.approvedRun(runId);
      return { ...approved };
    });
    const client = run.mode === "cloudflare" ? queueClient(this.env) : null;
    let provisioningFailed = false;

    try {
      await step.do("start provisioning", retry, async () => {
        if (Date.now() >= run.expiresAt) throw new Error("The approved sandbox has expired.");
        await agent.updateRun(runId, { phase: "provisioning" }, "Provisioning started", "The Workflow loaded the approved plan revision.");
      });

      const provision = async (kind: Side) => {
        const name = kind === "queue" ? run.plan.queueName : run.plan.deadLetterName;
        const attempted = await agent.queueWriteAttempted(runId, kind);
        const found = client
          ? await client.ensureQueue(name, attempted, () => agent.reserveQueue(runId, kind))
          : { queue: { id: name, name }, reconciled: attempted };
        if (!client) await agent.reserveQueue(runId, kind);
        if (kind === "queue" && await agent.takeInjectedFault(runId)) throw new Error("Injected response loss.");
        const label = kind === "queue" ? "Primary queue verified" : "Dead-letter queue verified";
        await agent.updateRun(runId, { [kind]: found.queue }, label,
          `${found.reconciled ? "Reused existing queue" : "Created queue"} · ${found.queue.id}`);
        return found.queue;
      };

      const queue = await step.do("ensure primary queue", retry, () => provision("queue"));
      const deadLetter = await step.do("ensure dead-letter queue", retry, () => provision("deadLetter"));

      await step.do("attach and verify consumer", retry, async () => {
        if (client) await client.ensureConsumer(queue, deadLetter, this.env.AERO_CONSUMER_SCRIPT, run.plan.retries);
        await agent.updateRun(runId, {}, "Consumer verified", `${run.plan.retries} retries · ${deadLetter.name}`);
        if (Date.now() >= run.expiresAt) throw new Error("The sandbox expired before verification completed.");
        await agent.updateRun(runId, { phase: "ready" }, "Sandbox ready", "Synthetic delivery tests are available.");
      });

      const remaining = Math.max(1, Math.ceil((run.expiresAt - Date.now()) / 1_000));
      try {
        await step.waitForEvent("wait for expiry or teardown", { type: "cleanup", timeout: `${remaining} seconds` });
      } catch {
        // Expiry proceeds through the same teardown as the operator action.
      }
    } catch (error) {
      provisioningFailed = true;
      console.error("aero provisioning failed", runId, error instanceof Error ? error.message : "unknown");
    }

    try {
      await step.do("start cleanup", retry, async () => {
        await agent.updateRun(runId, { phase: "cleaning" }, "Cleanup started",
          provisioningFailed ? "Provisioning failed. Removing any queues created by the run." : "Removing resources reserved by this run.");
      });
      const remove = async (kind: Side) => {
        if (!client || !await agent.queueWriteAttempted(runId, kind)) return;
        const current: Run = await agent.approvedRun(runId);
        const name = kind === "queue" ? run.plan.queueName : run.plan.deadLetterName;
        const queue = current[kind] ?? await client.find(name);
        if (queue) await client.remove(queue);
      };
      await step.do("remove primary queue", retry, () => remove("queue"));
      await step.do("remove dead-letter queue", retry, () => remove("deadLetter"));
      await step.do("finish cleanup", retry, async () => {
        await agent.updateRun(runId, { phase: provisioningFailed ? "failed" : "removed" },
          "Cleanup verified", client ? "Cloudflare no longer reports the queues created by this run." : "Simulated sandbox removed.");
      });
    } catch (error) {
      await step.do("record incomplete cleanup", retry, async () => {
        await agent.updateRun(runId, { phase: "cleanup_failed" }, "Cleanup incomplete", "Cloudflare did not confirm removal. Inspect the queue IDs in the run timeline.");
      });
      throw error;
    }
  }
}
