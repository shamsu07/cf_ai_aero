import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const base = process.env.AERO_URL;
assert.ok(base, "Set AERO_URL to the deployed lab.");
const key = process.env.AERO_OPERATOR_KEY;
const live = process.argv.includes("--live");
if (live) assert.ok(key, "Set AERO_OPERATOR_KEY for a live run.");
let cookie;
let runId;

async function request(path, body, allowed = 200) {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  if (live) headers["x-aero-operator"] = key;
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: body ? "POST" : "GET",
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  cookie ??= response.headers.get("set-cookie")?.split(";")[0];
  const result = await response.json();
  assert.equal(response.status, allowed, JSON.stringify(result));
  return result;
}

async function until(description, predicate) {
  const end = Date.now() + 65_000;
  while (Date.now() < end) {
    const lab = await request("lab");
    if (predicate(lab)) return lab;
    if (["failed", "cleanup_failed"].includes(lab.run?.phase)) throw new Error(JSON.stringify(lab.timeline));
    await wait(900);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

try {
  await request("lab");
  const example = await request("chat", {
    message: 'Create a webhook sandbox named "order-webhooks". Set retries to 2 and lifetime to 15 minutes.',
  });
  assert.equal(example.plan?.name, "order-webhooks", JSON.stringify(example.draft));
  assert.equal(example.plan?.retries, 2);
  assert.equal(example.plan?.ttlMinutes, 15);
  cookie = undefined;
  await request("lab");
  const draft = await request("chat", { message: "Create a webhook sandbox for smoke orders. Retry failed events twice." });
  assert.equal(draft.plan, null, JSON.stringify(draft));
  const complete = await request("chat", { message: "Keep it for 5 minutes." });
  assert.equal(complete.plan?.retries, 2, JSON.stringify(complete));
  assert.equal(complete.plan?.ttlMinutes, 5);
  const revised = await request("chat", { message: "Change the lifetime to 6 minutes." });
  assert.equal(revised.plan?.ttlMinutes, 6, JSON.stringify(revised));
  assert.notEqual(complete.plan.id, revised.plan.id);
  await request("approve", { planId: complete.plan.id, live, injectFault: true }, 409);
  assert.equal((await request("lab")).run, null);
  const isolated = await fetch(new URL("/api/lab", base));
  const fresh = await isolated.json();
  assert.equal(fresh.plan, null);
  assert.deepEqual(fresh.messages, []);

  runId = revised.plan.id;
  if (!live) {
    await request("approve", { planId: runId, live: true, injectFault: true }, 403);
    assert.equal((await request("lab")).run, null);
  }
  const approvals = await Promise.all([
    request("approve", { planId: runId, live, injectFault: true }),
    request("approve", { planId: runId, live, injectFault: true }),
  ]);
  assert.ok(approvals.every(({ run }) => run?.plan.id === runId));
  const ready = await until("provisioning", ({ run }) => run?.phase === "ready");
  const primary = ready.timeline.filter((event) => event.label === "Primary queue verified");
  assert.equal(primary.length, 1);
  assert.match(primary[0].detail, /Reused existing queue/);
  assert.ok(ready.timeline.some((event) => event.label === "Provisioning interrupted"));
  console.log(`Provisioned ${ready.run.mode} run ${runId} and reconciled queue ${ready.run.queue.id}`);

  for (const scenario of ["success", "fail"]) await request("test", { runId, scenario });
  const verified = await until("delivery evidence", ({ tests }) =>
    tests.success?.status === "processed" && tests.fail?.status === "dead-letter");
  const failureId = verified.tests.fail.eventId;
  assert.equal(verified.timeline.filter((event) => event.label === "Delivery failed" && event.detail.includes(failureId)).length, 3);
  assert.deepEqual(verified.tests.fail.deadLetterPayload, { type: "order.created", orderId: `demo-${failureId.slice(0, 8)}` });
  console.log(`Verified processed event and dead-letter event ${failureId} after 3 failed delivery attempts`);

  await request("cleanup", { runId });
  const final = await until("verified cleanup", ({ run }) => run?.phase === "removed");
  assert.ok(final.timeline.some((event) => event.label === "Cleanup verified"));
  console.log("Verified cleanup");
} finally {
  if (runId) {
    const current = await request("lab").catch(() => null);
    if (current?.run?.phase === "ready") await request("cleanup", { runId }).catch(() => {});
  }
}
