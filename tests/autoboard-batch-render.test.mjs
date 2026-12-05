// Batch rendering from the Review Boards overview: the bounded runner that
// sends paid renders, and the summary line a person reads afterwards.
//
// A render is paid the moment it is sent, so the runner's stop is held to
// three rules: nothing new starts after the stop, anything already started is
// reported as it actually finished (succeeded or failed, never "stopped" and
// never dropped), and what never started is listed by name.
//
// Runs against app/lib/autoboard directly (the shared core).

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BATCH_QUALITY_OPTIONS,
  BATCH_RENDER_CONCURRENCY,
  formatBatchRenderSummary,
  qualityLabelFor,
  runBoundedBatch,
  styleLabelFor,
} from "../app/lib/autoboard/batch-render.ts";
import { SUNBURST_QUALITY_OPTIONS } from "../app/lib/autoboard/render-options.ts";

// A worker whose every call is held open until the test settles it by hand, so
// the test decides exactly what is in flight when the stop arrives.
function controlledWorker() {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const worker = (item, index, signal) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve, reject) => {
      calls.push({
        item,
        index,
        signal,
        resolve: (value) => {
          inFlight -= 1;
          resolve(value);
        },
        reject: (error) => {
          inFlight -= 1;
          reject(error);
        },
      });
    });
  };
  return { worker, calls, maxInFlight: () => maxInFlight };
}

// Lets every pending promise continuation run, so lanes pick up their next item.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the quality list is the Sunburst quality list, unchanged and in order", () => {
  assert.deepEqual(
    BATCH_QUALITY_OPTIONS.map((option) => option.value),
    SUNBURST_QUALITY_OPTIONS,
  );
  assert.equal(BATCH_RENDER_CONCURRENCY, 3);
});

test("never more than the concurrency bound in flight, and every item succeeds", async () => {
  const items = ["a", "b", "c", "d", "e", "f", "g"];
  const control = controlledWorker();
  const run = runBoundedBatch(items, BATCH_RENDER_CONCURRENCY, control.worker);

  await settle();
  assert.equal(control.calls.length, 3, "three start at once");
  // Finish them one at a time; each finish lets exactly one more start.
  for (let finished = 0; finished < items.length; finished++) {
    await settle();
    const open = control.calls.filter((call) => !call.done);
    assert.ok(open.length <= 3, `${open.length} in flight`);
    open[0].done = true;
    open[0].resolve(`rendered ${open[0].item}`);
  }

  const result = await run;
  assert.equal(control.maxInFlight(), 3);
  assert.deepEqual(result.succeeded.map((entry) => entry.item).sort(), items);
  assert.deepEqual(result.succeeded.find((entry) => entry.item === "d").value, "rendered d");
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.notStarted, []);
  assert.equal(result.aborted, false);
});

test("one item's failure is isolated: the rest still run, and the run itself never rejects", async () => {
  const items = [1, 2, 3, 4, 5];
  const result = await runBoundedBatch(items, 3, async (item) => {
    if (item === 2) throw new Error("HTTP 500 from the render route");
    if (item === 4) throw "a bare string";
    return item * 10;
  });
  assert.deepEqual(result.succeeded.map((entry) => entry.item).sort(), [1, 3, 5]);
  assert.deepEqual(
    result.failed.map((entry) => [entry.item, entry.error]).sort(),
    [
      [2, "HTTP 500 from the render route"],
      [4, "a bare string"],
    ],
  );
  assert.ok(result.failed.every((entry) => entry.afterStop === undefined), "no stop, so no afterStop");
  assert.deepEqual(result.notStarted, []);
  assert.equal(result.aborted, false);
});

test("a stop starts nothing new, reports in-flight items as they finish, and lists the rest as not started", async () => {
  const items = ["k1", "k2", "k3", "k4", "k5", "k6", "k7"];
  const controller = new AbortController();
  const control = controlledWorker();
  const run = runBoundedBatch(items, 3, control.worker, { signal: controller.signal });

  await settle();
  assert.deepEqual(control.calls.map((call) => call.item), ["k1", "k2", "k3"]);
  // k1 finishes before the stop; its lane picks up k4.
  control.calls[0].resolve("ok-k1");
  await settle();
  assert.deepEqual(control.calls.map((call) => call.item), ["k1", "k2", "k3", "k4"]);

  controller.abort();
  // In flight when the stop came: k2 still finishes (the server had it), k3
  // fails on its own, and k4's worker honours the signal and rejects.
  control.calls[1].resolve("ok-k2");
  control.calls[2].reject(new Error("moderation refused the board"));
  const abortError = new Error("The operation was aborted.");
  abortError.name = "AbortError";
  control.calls[3].reject(abortError);

  const result = await run;
  assert.equal(control.calls.length, 4, "nothing started after the stop");
  assert.equal(result.aborted, true);
  assert.deepEqual(
    result.succeeded.map((entry) => [entry.item, entry.value]),
    [
      ["k1", "ok-k1"],
      ["k2", "ok-k2"],
    ],
  );
  assert.deepEqual(
    result.failed.map((entry) => [entry.item, entry.error, entry.afterStop]),
    [
      ["k3", "moderation refused the board", true],
      ["k4", "The operation was aborted.", true],
    ],
  );
  assert.deepEqual(result.notStarted, ["k5", "k6", "k7"]);
  // Every item is accounted for exactly once.
  assert.equal(result.succeeded.length + result.failed.length + result.notStarted.length, items.length);
});

test("each worker is handed the stop signal", async () => {
  const controller = new AbortController();
  const seen = [];
  await runBoundedBatch(["x", "y"], 3, async (_item, _index, signal) => {
    seen.push(signal);
  }, { signal: controller.signal });
  assert.deepEqual(seen, [controller.signal, controller.signal]);
});

test("a stop before the run starts sends nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const result = await runBoundedBatch(["a", "b", "c"], 3, async () => {
    calls += 1;
  }, { signal: controller.signal });
  assert.equal(calls, 0);
  assert.deepEqual(result.succeeded, []);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.notStarted, ["a", "b", "c"]);
  assert.equal(result.aborted, true);
});

test("a throwing progress callback cannot change or lose an item's outcome", async () => {
  const done = [];
  const result = await runBoundedBatch(["a", "b", "c", "d"], 2, async (item) => {
    if (item === "c") throw new Error("render failed");
    return item.toUpperCase();
  }, {
    onItemStart: (item) => {
      if (item === "a") throw new Error("UI start callback exploded");
    },
    onItemDone: (item, _index, outcome) => {
      done.push([item, outcome.ok]);
      if (item === "b") throw new Error("UI done callback exploded");
    },
  });
  assert.deepEqual(result.succeeded.map((entry) => entry.item).sort(), ["a", "b", "d"]);
  assert.deepEqual(result.failed.map((entry) => entry.item), ["c"]);
  assert.deepEqual(result.notStarted, []);
  assert.deepEqual(done.sort(), [
    ["a", true],
    ["b", true],
    ["c", false],
    ["d", true],
  ]);
});

test("no items, no work", async () => {
  let calls = 0;
  const result = await runBoundedBatch([], 3, async () => {
    calls += 1;
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { succeeded: [], failed: [], notStarted: [], aborted: false });
});

test("the summary says how many rendered, how many never started, and how many failed", () => {
  const spec = `${styleLabelFor("A")} · ${qualityLabelFor("low")}`;
  assert.equal(spec, "Editorial (A) · Low");

  assert.equal(
    formatBatchRenderSummary({
      succeededCount: 2,
      failedCount: 1,
      notStartedCount: 4,
      total: 7,
      aborted: true,
      quality: "low",
      variant: "A",
    }),
    `Batch render stopped: 2 of 7 boards rendered, 4 not started, 1 failed (${spec}).`,
  );
  assert.equal(
    formatBatchRenderSummary({
      succeededCount: 0,
      failedCount: 0,
      notStartedCount: 1,
      total: 1,
      aborted: true,
      quality: "low",
      variant: "A",
    }),
    `Batch render stopped: 0 of 1 board rendered, 1 not started (${spec}).`,
  );
  assert.equal(
    formatBatchRenderSummary({
      succeededCount: 3,
      failedCount: 0,
      notStartedCount: 0,
      total: 3,
      aborted: false,
      quality: "high",
      variant: "B",
    }),
    "Rendered 3 of 3 boards (Structured (B) · High).",
  );
  assert.equal(
    formatBatchRenderSummary({
      succeededCount: 2,
      failedCount: 1,
      notStartedCount: 0,
      total: 3,
      aborted: false,
      quality: "low",
      variant: "A",
      firstError: "HTTP 500",
    }),
    "Rendered 2 of 3 boards (1 failed — HTTP 500).",
  );
});
