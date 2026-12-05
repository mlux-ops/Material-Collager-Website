// Photo autofill for a review-board project: which rows it targets, what the
// paid tier is stated to cost before it runs, and the order and bounds of the
// requests it sends.
//
// Tiers 1 (the sheet's photos) and 2 (each row's reference link) are free.
// Tier 3 (a web search per row) is paid and must only ever be requested when
// the caller asked for it in so many words.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autofillTargets,
  formatAutofillSummary,
  paidSearchPlan,
  runPhotoAutofill,
} from "../app/lib/review-board-autofill.ts";

const TIMEOUT = { timeout: 5000 };

test("targets: distinct rows on any board slot, minus rows that already have a selected photo", () => {
  const boards = [
    { slots: [{ rowId: "r1", role: "faucet" }, { rowId: "r2", role: "sink" }] },
    { slots: [{ rowId: "r2", role: "sink" }, { rowId: "r3", role: "tile" }, { rowId: "", role: "blank" }] },
  ];
  const photos = [
    { rowId: "r1", status: "selected" },
    { rowId: "r2", status: "candidate" },
    { rowId: "r3", status: "rejected" },
  ];
  assert.deepEqual(autofillTargets(boards, photos), [
    { rowId: "r2", role: "sink" },
    { rowId: "r3", role: "tile" },
  ]);
  assert.deepEqual(autofillTargets([], photos), []);
});

test("paid plan counts one search at most per row without a photo, in plain words", () => {
  assert.equal(paidSearchPlan(7).maxSearches, 7);
  assert.match(paidSearchPlan(7).text, /7 rows without a photo = up to 7 paid web searches/);
  assert.match(paidSearchPlan(1).text, /1 row without a photo = up to 1 paid web search /);
  assert.equal(paidSearchPlan(0).maxSearches, 0);
  assert.equal(paidSearchPlan(-3).maxSearches, 0);
});

// A fake photos route: records every body, answers per action.
function fakeRoute({ sync = () => ({ remainingRowIds: [] }), row = () => ({ status: "none_found" }) } = {}) {
  const bodies = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const post = async (body) => {
    bodies.push(structuredClone(body));
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      if (body.action === "sync-smartsheet") return { ok: true, ...sync(body) };
      return { ok: true, ...row(body) };
    } finally {
      inFlight -= 1;
    }
  };
  return { bodies, post, get maxInFlight() {
    return maxInFlight;
  } };
}

const targets = (n) => Array.from({ length: n }, (_, index) => ({ rowId: `r${index + 1}`, role: "item" }));

test("free run: never asks for a web search", TIMEOUT, async () => {
  const route = fakeRoute({ row: () => ({ status: "autofilled", webSearchIssued: false }) });
  const summary = await runPhotoAutofill({
    targets: targets(5),
    hasSheet: false,
    useWebSearch: false,
    post: route.post,
    isStopped: () => false,
  });
  const rowBodies = route.bodies.filter((body) => body.action === "autofill-row");
  assert.equal(rowBodies.length, 5);
  assert.ok(rowBodies.every((body) => body.useWebSearch === false));
  assert.equal(route.bodies.some((body) => body.action === "sync-smartsheet"), false, "no sheet, no sync");
  assert.equal(summary.resolved, 5);
  assert.equal(summary.webSearchIssued, 0);
});

test("only an explicit true sends useWebSearch: true", TIMEOUT, async () => {
  const route = fakeRoute();
  await runPhotoAutofill({ targets: targets(2), hasSheet: false, useWebSearch: "yes", post: route.post, isStopped: () => false });
  assert.ok(route.bodies.every((body) => body.useWebSearch === false));
});

test("paid run counts the searches the server reports it sent, and collects the reasons", TIMEOUT, async () => {
  const route = fakeRoute({
    row: (body) =>
      body.rowId === "r1"
        ? { status: "candidates_added", webSearchIssued: true, referenceError: "HTTP 404" }
        : { status: "none_found", webSearchIssued: body.rowId !== "r3", webSearchError: "no match" },
  });
  const summary = await runPhotoAutofill({
    targets: targets(3),
    hasSheet: false,
    useWebSearch: true,
    post: route.post,
    isStopped: () => false,
  });
  assert.ok(route.bodies.every((body) => body.useWebSearch === true));
  assert.equal(summary.webSearchIssued, 2);
  assert.equal(summary.resolved, 1);
  assert.deepEqual(summary.referenceErrors, ["HTTP 404"]);
  assert.deepEqual(summary.webSearchErrors, ["no match"]);
  const text = formatAutofillSummary(summary, { paid: true });
  assert.match(text, /2 paid web searches sent/);
  assert.match(text, /Reference links: HTTP 404/);
  assert.match(text, /Web search: no match/);
});

test("sheet sync is driven by remainingRowIds until empty, then the rest go to the links tier", TIMEOUT, async () => {
  const rounds = [["r3", "r4", "r5"], ["r5"], []];
  let call = 0;
  const route = fakeRoute({ sync: () => ({ remainingRowIds: rounds[call++] }) });
  const summary = await runPhotoAutofill({
    targets: targets(5),
    hasSheet: true,
    useWebSearch: false,
    post: route.post,
    listSelectedRowIds: async () => new Set(["r1", "r4"]),
    isStopped: () => false,
  });
  const syncs = route.bodies.filter((body) => body.action === "sync-smartsheet");
  assert.deepEqual(
    syncs.map((body) => body.rowIds),
    [["r1", "r2", "r3", "r4", "r5"], ["r3", "r4", "r5"], ["r5"]],
  );
  const rows = route.bodies.filter((body) => body.action === "autofill-row").map((body) => body.rowId);
  assert.deepEqual(rows.sort(), ["r2", "r3", "r5"]);
  assert.equal(summary.fromSheet, 2);
});

test("a sheet sync that stops shrinking ends the loop instead of spinning", TIMEOUT, async () => {
  const route = fakeRoute({ sync: (body) => ({ remainingRowIds: body.rowIds }) });
  await runPhotoAutofill({
    targets: targets(3),
    hasSheet: true,
    useWebSearch: false,
    post: route.post,
    isStopped: () => false,
  });
  assert.equal(route.bodies.filter((body) => body.action === "sync-smartsheet").length, 1);
});

test("a failed sheet sync is reported and every row still goes to the links tier", TIMEOUT, async () => {
  const post = async (body) => {
    if (body.action === "sync-smartsheet") throw new Error("Smartsheet 401");
    return { status: "none_found" };
  };
  const summary = await runPhotoAutofill({ targets: targets(2), hasSheet: true, useWebSearch: false, post, isStopped: () => false });
  assert.equal(summary.checked, 2);
  assert.match(summary.requestErrors[0], /Smartsheet 401/);
});

test("concurrency is bounded at 3", TIMEOUT, async () => {
  const route = fakeRoute();
  await runPhotoAutofill({ targets: targets(10), hasSheet: false, useWebSearch: false, post: route.post, isStopped: () => false });
  assert.ok(route.maxInFlight <= 3, `max in flight ${route.maxInFlight}`);
});

test("a stop starts no new request; those already sent finish and are counted", TIMEOUT, async () => {
  let stopped = false;
  const sent = [];
  const post = async (body) => {
    sent.push(body.rowId);
    await new Promise((resolve) => setImmediate(resolve));
    stopped = true; // the stop arrives while the first wave is in flight
    return { status: "autofilled", webSearchIssued: true };
  };
  const summary = await runPhotoAutofill({
    targets: targets(8),
    hasSheet: false,
    useWebSearch: true,
    post,
    isStopped: () => stopped,
  });
  assert.equal(sent.length, 3, "only the first three were ever sent");
  assert.equal(summary.checked, 3);
  assert.equal(summary.webSearchIssued, 3, "a search already sent is counted, not called stopped");
  assert.equal(summary.notStarted, 5);
  assert.equal(summary.stopped, true);
  assert.match(formatAutofillSummary(summary, { paid: true }), /stopped: 3 of 8 rows checked.*5 not started/);
});

test("a stop before anything starts sends nothing at all", TIMEOUT, async () => {
  const route = fakeRoute();
  const summary = await runPhotoAutofill({
    targets: targets(4),
    hasSheet: true,
    useWebSearch: true,
    post: route.post,
    isStopped: () => true,
  });
  assert.equal(route.bodies.length, 0);
  assert.equal(summary.notStarted, 4);
});

test("free run summary says no web search was sent", () => {
  const text = formatAutofillSummary(
    {
      total: 4,
      checked: 4,
      resolved: 1,
      fromSheet: 0,
      webSearchIssued: 0,
      referenceErrors: [],
      webSearchErrors: [],
      requestErrors: [],
      stopped: false,
      notStarted: 0,
    },
    { paid: false },
  );
  assert.match(text, /1 of 4 rows got a photo/);
  assert.match(text, /No web search was sent/);
});
