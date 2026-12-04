import assert from "node:assert/strict";
import { test } from "node:test";
import { applyInterpretation, approvePlan, createPlan, shouldRetry } from "../src/domain.ts";

const interpretation = { name: null, retries: null, ttlMinutes: null, unsupported: false };
const id = "a50a2b4f-2d90-4dd6-a9b9-564c694a14a3";
const spec = { name: "order-webhooks", retries: 2, ttlMinutes: 15 };

test("plans require explicit values and retain them across turns", () => {
  const first = applyInterpretation({}, { ...interpretation, name: "Order Webhooks", retries: 2 });
  assert.deepEqual(first.draft, { name: "order-webhooks", retries: 2 });
  assert.equal(first.spec, undefined);
  const next = applyInterpretation(first.draft, { ...interpretation, ttlMinutes: 15 });
  assert.deepEqual(next.spec, spec);
});

test("requests outside the catalog or policy cannot create a plan", () => {
  assert.equal(applyInterpretation(spec, { ...interpretation, unsupported: true }).spec, undefined);
  assert.equal(applyInterpretation(spec, { ...interpretation, retries: 10 }).spec, undefined);
  assert.equal(applyInterpretation(spec, { ...interpretation, ttlMinutes: 121 }).spec, undefined);
});

test("approval is tied to one immutable revision", () => {
  const old = createPlan(spec, id);
  const revised = createPlan({ ...spec, retries: 1 }, "74d7fe80-ad79-4a1d-b4e2-52639b549bee");
  assert.throws(() => approvePlan(revised, old.id, 1000, "simulation", false), /plan has changed/);
  const run = approvePlan(revised, revised.id, 1000, "simulation", false);
  assert.equal(run.expiresAt, 901_000);
  assert.equal(run.plan.retries, 1);
  assert.notEqual(old.queueName, revised.queueName);
  assert.ok(revised.deadLetterName.length <= 63);
});

test("delivery faults are deterministic across redelivery", () => {
  assert.equal(shouldRetry("success", 1), false);
  assert.equal(shouldRetry("retry", 1), true);
  assert.equal(shouldRetry("retry", 2), false);
  assert.equal(shouldRetry("fail", 3), true);
});
