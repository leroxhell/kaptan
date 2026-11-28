import assert from "node:assert/strict";
import test from "node:test";
import { RequestGeneration } from "../src/lib/requestGeneration";

test("a replaced request is aborted and its late result cannot become current", () => {
  const requests = new RequestGeneration();
  const first = requests.begin();
  const second = requests.begin();

  assert.equal(first.signal.aborted, true);
  assert.equal(first.isLatest(), false);
  assert.equal(first.isCurrent(), false);
  assert.equal(second.signal.aborted, false);
  assert.equal(second.isLatest(), true);
  assert.equal(second.isCurrent(), true);

  second.finish();
  assert.equal(second.isLatest(), false);
  assert.equal(second.isCurrent(), false);
});

test("scope invalidation and timeout both reject late results", async () => {
  const requests = new RequestGeneration();
  const invalidated = requests.begin();
  requests.invalidate();
  assert.equal(invalidated.signal.aborted, true);
  assert.equal(invalidated.isCurrent(), false);

  const timedOut = requests.begin(5);
  await new Promise<void>((resolve) => timedOut.signal.addEventListener("abort", () => resolve(), { once: true }));
  assert.equal(timedOut.signal.aborted, true);
  assert.equal(timedOut.isLatest(), true);
  assert.equal(timedOut.isCurrent(), false);
  timedOut.finish();

  const finished = requests.begin(5);
  finished.finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(finished.signal.aborted, false);
});
