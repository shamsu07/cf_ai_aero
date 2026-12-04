import { z } from "zod";
import { testMessageSchema, type Resource, type TestMessage } from "./domain.ts";

const resourceSchema = z.object({
  queue_id: z.string().regex(/^[a-f0-9]{32}$/i),
  queue_name: z.string(),
});

const consumerSchema = z.object({
  type: z.string().optional(),
  script_name: z.string().optional(),
  dead_letter_queue: z.string().optional(),
  settings: z.object({ max_retries: z.number().optional() }).optional(),
});

const envelopeSchema = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  errors: z.array(z.object({ code: z.number() })).optional(),
  result_info: z.object({ total_pages: z.number().optional() }).optional(),
});

function resource(item: z.infer<typeof resourceSchema>): Resource {
  return { id: item.queue_id, name: item.queue_name };
}

export class QueueClient {
  private readonly base: string;
  private readonly token: string;
  private readonly send: typeof fetch;

  constructor(account: string, token: string, send: typeof fetch = fetch) {
    this.base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/queues`;
    this.token = token;
    this.send = send;
  }

  private async request(path: string, method = "GET", body?: object, allowMissing = false) {
    const response = await this.send(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (allowMissing && response.status === 404) return null;
    const parsed = envelopeSchema.safeParse(await response.json().catch(() => null));
    if (!response.ok || !parsed.success || !parsed.data.success) {
      const codes = parsed.success ? parsed.data.errors?.map((error) => error.code).join(", ") : "";
      throw new Error(`Queues API returned HTTP ${response.status}${codes ? ` (${codes})` : ""}.`);
    }
    return parsed.data;
  }

  async find(name: string): Promise<Resource | undefined> {
    for (let page = 1; ; page += 1) {
      const result = await this.request(`?per_page=100&page=${page}`);
      const queues = z.array(resourceSchema).parse(result?.result);
      const match = queues.find((queue) => queue.queue_name === name);
      if (match) return resource(match);
      const pages = result?.result_info?.total_pages;
      if (pages ? page >= pages : queues.length < 100) return;
    }
  }

  async ensureQueue(name: string, allowExisting: boolean, beforeCreate: () => Promise<unknown>) {
    const existing = await this.find(name);
    if (existing) {
      if (!allowExisting) throw new Error("The reserved queue name is already in use.");
      return { queue: existing, reconciled: true };
    }
    await beforeCreate();
    const response = await this.request("", "POST", { queue_name: name });
    const queue = resource(resourceSchema.parse(response?.result));
    if (queue.name !== name) throw new Error("Cloudflare returned an unexpected queue name.");
    return { queue, reconciled: false };
  }

  private async listConsumers(queue: Resource) {
    const response = await this.request(`/${queue.id}/consumers`);
    return z.array(consumerSchema).parse(response?.result);
  }

  async ensureConsumer(queue: Resource, deadLetter: Resource, script: string, retries: number) {
    const consumers = await this.listConsumers(queue);
    if (consumers.length) {
      if (consumers.length !== 1 || !this.matchesConsumer(consumers[0], deadLetter, script, retries)) {
        throw new Error("The primary queue already has an unexpected consumer.");
      }
      return;
    }
    await this.request(`/${queue.id}/consumers`, "POST", {
      type: "worker",
      script_name: script,
      dead_letter_queue: deadLetter.name,
      settings: { max_retries: retries, batch_size: 1, max_wait_time_ms: 1000, retry_delay: 1 },
    });
    const verified = await this.listConsumers(queue);
    if (verified.length !== 1 || !this.matchesConsumer(verified[0], deadLetter, script, retries)) {
      throw new Error("Cloudflare has not confirmed the requested consumer settings.");
    }
  }

  private matchesConsumer(consumer: z.infer<typeof consumerSchema> | undefined, deadLetter: Resource, script: string, retries: number) {
    return consumer?.script_name === script &&
      consumer.dead_letter_queue === deadLetter.name &&
      consumer.settings?.max_retries === retries;
  }

  async remove(queue: Resource) {
    const path = `/${queue.id}`;
    const before = await this.request(path, "GET", undefined, true);
    if (before === null) return;
    if (resourceSchema.parse(before.result).queue_name !== queue.name) {
      throw new Error("Queue identity changed. Cleanup was stopped.");
    }
    await this.request(path, "DELETE", undefined, true);
    if (await this.request(path, "GET", undefined, true) !== null) {
      throw new Error("Cloudflare still reports the queue after deletion.");
    }
  }

  async push(queue: Resource, message: TestMessage) {
    await this.request(`/${queue.id}/messages`, "POST", {
      body: message,
    });
  }

  async readDeadLetter(queue: Resource, eventId: string) {
    const response = await this.request(`/${queue.id}/messages/peek`, "POST", { batch_size: 10 });
    const result = z.object({
      messages: z.array(z.object({ body: z.string() })).optional(),
    }).parse(response?.result);
    for (const { body } of result.messages ?? []) {
      for (const decode of [() => body, () => atob(body)]) {
        try {
          const message = testMessageSchema.safeParse(JSON.parse(decode()));
          if (message.success && message.data.eventId === eventId) return message.data.payload;
        } catch {
          // The API can return text or base64-encoded JSON.
        }
      }
    }
  }
}

export function queueClient(env: Env) {
  if (!env.AERO_ACCOUNT_ID || !env.AERO_QUEUES_TOKEN) throw new Error("Cloudflare queue access is not configured.");
  return new QueueClient(env.AERO_ACCOUNT_ID, env.AERO_QUEUES_TOKEN);
}
