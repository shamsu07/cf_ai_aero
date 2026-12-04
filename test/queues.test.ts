import assert from "node:assert/strict";
import { test } from "node:test";
import { QueueClient } from "../src/queues.ts";

const name = "aero-order-a50a2b4f2d904dd6a9b9564c694a14a3";
const id = "70b00b832936465284c0a5771ba7e952";
const apiQueue = { queue_id: id, queue_name: name };
const queue = { id, name };
const response = (result: unknown) => Response.json({ success: true, result });

test("a committed create with a lost response is reconciled without a second write", async () => {
  let created = false;
  let writes = 0;
  let reserved = false;
  const client = new QueueClient("test-account", "test-token", async (_url, options) => {
    if (options?.method === "POST") {
      assert.equal(reserved, true);
      writes += 1;
      created = true;
      throw new TypeError("response lost");
    }
    return response(created ? [apiQueue] : []);
  });

  const reserve = async () => { reserved = true; };
  await assert.rejects(() => client.ensureQueue(name, reserved, reserve), /response lost/);
  assert.deepEqual(await client.ensureQueue(name, reserved, reserve), { queue, reconciled: true });
  assert.equal(writes, 1);
});

test("a pre-existing queue is rejected without a reservation or provider write", async () => {
  const client = new QueueClient("test-account", "test-token", async (_url, options) => {
    assert.equal(options?.method, "GET");
    return response([apiQueue]);
  });
  await assert.rejects(() => client.ensureQueue(name, false, async () => assert.fail("unexpected reservation")), /already in use/);
});

test("consumer verification compares the retry count and dead-letter target", async () => {
  const deadLetter = { id: "48e4ecd5db1a48e39b9afe42876b8e4a", name: `${name}-dlq` };
  let settings: unknown;
  const client = new QueueClient("test-account", "test-token", async (_url, options) => {
    if (options?.method === "POST") {
      settings = JSON.parse(String(options.body));
      return response(settings);
    }
    return response(settings ? [settings] : []);
  });
  await client.ensureConsumer(queue, deadLetter, "aero-webhook-lab", 2);
  await assert.rejects(() => client.ensureConsumer(queue, deadLetter, "aero-webhook-lab", 1), /unexpected consumer/);
});

test("cleanup verifies identity before issuing a delete", async () => {
  const client = new QueueClient("test-account", "test-token", async (_url, options) => {
    assert.equal(options?.method, "GET");
    return response({ ...apiQueue, queue_name: "some-other-resource" });
  });
  await assert.rejects(() => client.remove(queue), /identity changed/);
});

test("dead-letter evidence is matched by the test event ID", async () => {
  const event = {
    session: "0".repeat(64),
    runId: "a50a2b4f-2d90-4dd6-a9b9-564c694a14a3",
    eventId: "a4a8c4df-a7d6-4236-bad9-768aace5186f",
    scenario: "fail",
    payload: { type: "order.created", orderId: "demo-a4a8c4df" },
  };
  const client = new QueueClient("test-account", "test-token", async () => response({
    messages: [{ body: btoa(JSON.stringify(event)) }],
  }));
  assert.deepEqual(await client.readDeadLetter(queue, event.eventId), event.payload);
  assert.equal(await client.readDeadLetter(queue, "unrelated-event"), undefined);
});
