// What the review board shows about a render, and what it builds on.
//
// A pending or failed render has no image. None of the helpers here may treat
// one as an image: not as the card's featured preview, not as the stage
// anchor a Confirm or Final sends as its layout, not in the compare split.
// Staleness and cost are judged per stage.

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderOptionsHash, resolveRenderOptions } from "../app/lib/autoboard/render-options.ts";
import {
  estimateBatchDraftCost,
  hasRenderImage,
  isRenderStale,
  latestImagePair,
  pickFeaturedRender,
  pickStageAnchor,
  renderDisplayState,
  renderStateLabel,
  stageRenderCost,
  stageRenderOptions,
} from "../app/lib/review-board-renders.ts";

let clock = 1000;
function render(overrides = {}) {
  clock += 1;
  const status = overrides.status ?? "candidate";
  return {
    id: `r${clock}`,
    kind: "draft",
    variant: "A",
    status,
    hasImage: ["candidate", "picked", "approved"].includes(status),
    selectionHash: "sel",
    renderOptionsHash: "",
    quality: "low",
    createdAt: clock,
    ...overrides,
  };
}

test("render state: pending is in progress, failed is failed, only image statuses with hasImage are images", () => {
  assert.equal(renderDisplayState({ status: "pending", hasImage: false }), "pending");
  assert.equal(renderDisplayState({ status: "failed", hasImage: false }), "failed");
  for (const status of ["candidate", "picked", "approved"]) {
    assert.equal(renderDisplayState({ status, hasImage: true }), "image");
    // The server's hasImage is the authority: no flag, no image.
    assert.equal(renderDisplayState({ status, hasImage: false }), "failed");
    assert.equal(renderDisplayState({ status }), "failed");
  }
  // A status this page does not know is never drawn and never "forever in progress".
  assert.equal(renderDisplayState({ status: "mystery", hasImage: true }), "failed");
  assert.equal(hasRenderImage({ status: "pending", hasImage: true }), false);
});

test("render state labels say what a no-image render is, including that a failure may have been billed", () => {
  assert.equal(renderStateLabel({ status: "pending", hasImage: false }), "Rendering…");
  assert.match(renderStateLabel({ status: "failed", hasImage: false }), /may have been billed/);
  assert.equal(renderStateLabel({ status: "approved", hasImage: true }), null);
});

test("featured render: furthest stage, then approved > picked > candidate, then newest", () => {
  const draftApproved = render({ kind: "draft", status: "approved" });
  const confirmCandidate = render({ kind: "confirm", status: "candidate" });
  const confirmPicked = render({ kind: "confirm", status: "picked" });
  const confirmNewer = render({ kind: "confirm", status: "candidate" });
  assert.equal(pickFeaturedRender([draftApproved, confirmCandidate, confirmPicked, confirmNewer]).id, confirmPicked.id);
  assert.equal(pickFeaturedRender([draftApproved, confirmCandidate, confirmNewer]).id, confirmNewer.id);
  assert.equal(pickFeaturedRender([]), null);
});

test("featured render skips pending and failed renders, however far along their stage", () => {
  const draft = render({ kind: "draft" });
  const finalPending = render({ kind: "final", status: "pending" });
  const finalFailed = render({ kind: "final", status: "failed" });
  assert.equal(pickFeaturedRender([draft, finalPending, finalFailed]).id, draft.id);
  assert.equal(pickFeaturedRender([finalPending, finalFailed]), null);
});

test("stage anchor: approved, else picked, else the only one; never a render without an image", () => {
  const a = render({ kind: "draft" });
  const b = render({ kind: "draft" });
  assert.equal(pickStageAnchor([a, b], "draft"), null, "two candidates and no choice is no anchor");
  const picked = render({ kind: "draft", status: "picked" });
  assert.equal(pickStageAnchor([a, b, picked], "draft").id, picked.id);
  const approved = render({ kind: "draft", status: "approved" });
  assert.equal(pickStageAnchor([a, picked, approved], "draft").id, approved.id);
  // A failed draft beside one real draft leaves that one as the sole anchor.
  const failed = render({ kind: "draft", status: "failed" });
  assert.equal(pickStageAnchor([a, failed], "draft").id, a.id);
  assert.equal(pickStageAnchor([failed, render({ kind: "draft", status: "pending" })], "draft"), null);
  assert.equal(pickStageAnchor([a], "confirm"), null);
});

test("compare pair uses only renders with an image", () => {
  const older = render();
  const newer = render();
  const pending = render({ status: "pending" });
  const failed = render({ status: "failed" });
  const pair = latestImagePair([older, pending, newer, failed]);
  assert.equal(pair.latest.id, newer.id);
  assert.equal(pair.previous.id, older.id);
  assert.deepEqual(latestImagePair([pending, failed]), { latest: null, previous: null });
});

const board = (quality = null, background = null) => ({ selectionHash: "sel", state: { quality, background } });
const hashFor = (kind, quality = null) =>
  renderOptionsHash(resolveRenderOptions({ renderOptions: quality ? { quality } : {} }, kind));

test("staleness is per stage: a Confirm made at the confirm default is current, a draft's hash on it is not", () => {
  const confirm = render({ kind: "confirm", renderOptionsHash: hashFor("confirm") });
  assert.equal(isRenderStale(board(), confirm), false);
  const confirmWithDraftHash = render({ kind: "confirm", renderOptionsHash: hashFor("draft") });
  assert.equal(isRenderStale(board(), confirmWithDraftHash), true);
  const final = render({ kind: "final", renderOptionsHash: hashFor("final") });
  assert.equal(isRenderStale(board(), final), false);
});

test("staleness: a changed selection is stale whatever the options", () => {
  const draft = render({ kind: "draft", renderOptionsHash: hashFor("draft"), selectionHash: "old" });
  assert.equal(isRenderStale(board(), draft), true);
  assert.equal(isRenderStale(null, render()), true);
});

test("staleness: saving a quality makes renders made at the old one stale, per their own stage", () => {
  const draft = render({ kind: "draft", renderOptionsHash: hashFor("draft") });
  assert.equal(isRenderStale(board(), draft), false);
  assert.equal(isRenderStale(board("high"), draft), true);
  // Final lifts low to high, so a final made at the default is current under a saved "low".
  const final = render({ kind: "final", renderOptionsHash: hashFor("final") });
  assert.equal(isRenderStale(board("low"), final), false);
});

test("stage options follow the stage defaults and the final floor", () => {
  assert.equal(stageRenderOptions(board(), "draft").quality, "low");
  assert.equal(stageRenderOptions(board(), "confirm").quality, "medium");
  assert.equal(stageRenderOptions(board(), "final").quality, "high");
  assert.equal(stageRenderOptions(board("medium"), "final").quality, "high");
  assert.equal(stageRenderOptions(board("xhigh"), "final").quality, "xhigh");
});

test("stage cost: Confirm and Final upload the layout as one more image; xhigh/max/auto have no figure", () => {
  const base = { collageType: "kitchen_material_palette", referenceCount: 6, state: { quality: null, background: null } };
  const draft = stageRenderCost({ ...base, kind: "draft" });
  const confirm = stageRenderCost({ ...base, kind: "confirm" });
  const final = stageRenderCost({ ...base, kind: "final" });
  assert.equal(draft.inputImages, 6);
  assert.equal(confirm.inputImages, 7);
  assert.equal(final.inputImages, 7);
  assert.equal(draft.quality, "low");
  assert.equal(confirm.quality, "medium");
  assert.equal(final.quality, "high");
  assert.ok(draft.breakdown && draft.breakdown.totalUsd > 0);
  assert.ok(final.breakdown && final.breakdown.totalUsd > draft.breakdown.totalUsd);
  for (const quality of ["xhigh", "max", "auto"]) {
    assert.equal(stageRenderCost({ ...base, kind: "draft", quality }).breakdown, null, quality);
  }
});

test("batch estimate totals each board's draft at the chosen quality, or gives none rather than a partial", () => {
  const boards = [
    { collageType: "kitchen_material_palette", referenceCount: 4 },
    { collageType: "bathroom_fixture_collage", referenceCount: 6 },
  ];
  const each = boards.map(
    (entry) =>
      stageRenderCost({ ...entry, kind: "draft", state: { quality: null, background: null }, quality: "medium" }).breakdown
        .totalUsd,
  );
  const total = estimateBatchDraftCost(boards, "medium");
  assert.ok(Math.abs(total - (each[0] + each[1])) < 1e-9);
  assert.equal(estimateBatchDraftCost(boards, "auto"), null);
  assert.equal(estimateBatchDraftCost([], "low"), 0);
});
