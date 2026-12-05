// What the review board shows about its renders, decided in one place.
//
// A render row exists before its image does: the server records it `pending`
// before the paid call, and keeps it as `failed` when the call may have been
// billed but no image came back (app/lib/autoboard-renders.ts). Neither has an
// image. A `pending` row whose Worker died would otherwise read as in progress
// for ever, so the server reports a `pending` row older than its cutoff
// (PENDING_RENDER_STALE_MS, 15 minutes) as `failed`, with no image, while the
// D1 row stays `pending` so a late image can still land. This page therefore
// needs no clock of its own: what arrives as `pending` was young enough to be
// in flight when the list was read.
//
// Every surface that shows or uses a render — a card's featured
// preview, the drawer's stage and strip, the compare split, the Confirm and
// Final layout source, a hand-off — goes through renderDisplayState here, so
// none of them can draw an <img> for, offer a pick on, or send as a layout a
// render with nothing behind it.
//
// Staleness and cost are per STAGE: a Confirm or Final render was made under
// its own stage's quality, and is billed with the approved layout riding
// along as one more input image. Framework-free so node --test can exercise
// it without a DOM.

import { renderOptionsHash, resolveRenderOptions, type RenderKind } from "./autoboard/render-options.ts";
import type { Board } from "./autoboard/types.ts";
import type { BoardRender } from "./autoboard-renders.ts";
import { collageRenderCostBasis, estimateCollageRenderCost } from "./collage-cost.ts";
import type { CollageType, Quality } from "./collage.ts";
import type { RunCostBreakdown } from "./image-cost.ts";

export type { BoardRender };

export type RenderDisplayState = "image" | "pending" | "failed";

const IMAGE_STATUSES = new Set(["candidate", "picked", "approved"]);

/**
 * "image" only for a render the server says has one. A pending render is in
 * flight: the server already reports a `pending` row past its cutoff, one
 * whose Worker died mid-render, as `failed`. Anything else without an image —
 * `failed`, or a status this page does not know — is shown as failed, never
 * as an image and never as forever in progress.
 */
export function renderDisplayState(render: { status: string; hasImage?: boolean }): RenderDisplayState {
  if (render.status === "pending") return "pending";
  if (render.hasImage === true && IMAGE_STATUSES.has(render.status)) return "image";
  return "failed";
}

export function hasRenderImage(render: { status: string; hasImage?: boolean }): boolean {
  return renderDisplayState(render) === "image";
}

/** Plain words for a render with no image, or null for one that has one. */
export function renderStateLabel(render: { status: string; hasImage?: boolean }): string | null {
  const state = renderDisplayState(render);
  if (state === "pending") return "Rendering…";
  if (state === "failed") return "Failed — may have been billed";
  return null;
}

export function safeRenderKind(kind: string | undefined): RenderKind {
  if (kind === "final" || kind === "confirm") return kind;
  return "draft";
}

type RankedRender = { kind: string; status: string; hasImage?: boolean; createdAt: number };

const STAGE_RANK: Record<string, number> = { final: 3, confirm: 2, draft: 1 };
const STATUS_RANK: Record<string, number> = { approved: 3, picked: 2, candidate: 1 };

/**
 * The render a board is represented by: the furthest stage reached (final >
 * confirm > draft), then approved > picked > candidate, then the newest. Only
 * renders with an image are eligible; null when there is none.
 */
export function pickFeaturedRender<T extends RankedRender>(renders: readonly T[]): T | null {
  const eligible = renders.filter(hasRenderImage);
  if (!eligible.length) return null;
  return (
    [...eligible].sort((a, b) => {
      const stageDiff = (STAGE_RANK[b.kind] ?? 0) - (STAGE_RANK[a.kind] ?? 0);
      if (stageDiff !== 0) return stageDiff;
      const statusDiff = (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0);
      if (statusDiff !== 0) return statusDiff;
      return b.createdAt - a.createdAt;
    })[0] ?? null
  );
}

/**
 * The render a later stage builds on: this stage's approved render, else its
 * picked one, else its only one. Only renders with an image count — a pending
 * or failed render has nothing to send as Image 1.
 */
export function pickStageAnchor<T extends RankedRender>(renders: readonly T[], stage: RenderKind): T | null {
  const matching = renders
    .filter((entry) => safeRenderKind(entry.kind) === stage && hasRenderImage(entry))
    .sort((a, b) => b.createdAt - a.createdAt);
  return (
    matching.find((entry) => entry.status === "approved") ??
    matching.find((entry) => entry.status === "picked") ??
    (matching.length === 1 ? matching[0] : null)
  );
}

/** The newest render with an image, and the newest one before it, for the compare split. */
export function latestImagePair<T extends RankedRender & { id: string }>(
  renders: readonly T[],
): { latest: T | null; previous: T | null } {
  const withImage = renders.filter(hasRenderImage).sort((a, b) => b.createdAt - a.createdAt);
  return { latest: withImage[0] ?? null, previous: withImage[1] ?? null };
}

/** The board fields staleness and stage options are read from. */
export type StageBoard = {
  selectionHash: string;
  state: { quality: string | null; background: string | null };
};

function sparseBoard(board: StageBoard): Board {
  return {
    renderOptions: {
      ...(board.state.quality ? { quality: board.state.quality } : {}),
      ...(board.state.background ? { background: board.state.background } : {}),
    },
  } as unknown as Board;
}

/** The options a render of this stage would be made under now (the stage default unless the board saved one). */
export function stageRenderOptions(board: StageBoard, kind: RenderKind): { quality: string; background: string } {
  return resolveRenderOptions(sparseBoard(board), kind);
}

/**
 * A render no longer shows what the board says: its selection changed, or the
 * options its OWN stage resolves to changed. The same two comparisons as the
 * server's renderRecordIsStale, with the stage taken from the render rather
 * than assumed to be a draft. A render with no recorded options hash is
 * compared on options only once the board has saved some, as there.
 */
export function isRenderStale(
  board: StageBoard | null,
  render: { kind: string; selectionHash: string; renderOptionsHash: string },
): boolean {
  if (!board) return true;
  if (render.selectionHash !== board.selectionHash) return true;
  const hasSaved = Boolean(board.state.quality || board.state.background);
  if (render.renderOptionsHash || hasSaved) {
    const expected = stageRenderOptions(board, safeRenderKind(render.kind));
    if (render.renderOptionsHash !== renderOptionsHash(expected)) return true;
  }
  return false;
}

export type StageCost = {
  /** The quality tier the server will run this stage at. */
  quality: string;
  /** Every image the request uploads: the references, plus the layout for Confirm and Final. */
  inputImages: number;
  /** Null when the estimator has no honest figure (xhigh, max, auto). */
  breakdown: RunCostBreakdown | null;
};

/**
 * The estimate for one render of `kind`, priced on the payload
 * renderBoardDraft (app/lib/autoboard-renders.ts) builds for it: orientation
 * "default"; a draft at standard resolution; a Confirm as a studio render at
 * standard resolution; a Final at final resolution, where the quality floor is
 * high. Confirm and Final send the approved layout as Image 1, so they upload
 * one image more than the board's references. `quality` overrides the board's
 * saved choice the way the batch render's selector does.
 */
export function stageRenderCost(input: {
  collageType: string;
  kind: RenderKind;
  referenceCount: number;
  state: { quality: string | null; background: string | null };
  quality?: string;
}): StageCost {
  const options = resolveRenderOptions(
    sparseBoard({ selectionHash: "", state: input.state }),
    input.kind,
    input.quality ? { quality: input.quality } : {},
  );
  const inputImages = input.referenceCount + (input.kind === "draft" ? 0 : 1);
  const basis = collageRenderCostBasis(
    {
      collageType: input.collageType as CollageType,
      orientation: "default",
      quality: options.quality as Quality,
      outputResolution: input.kind === "final" ? "final" : "standard",
      renderKind: input.kind === "draft" ? "draft" : input.kind === "confirm" ? "studio" : "final",
      layoutReference: input.kind !== "draft",
      items: [],
    },
    inputImages,
  );
  return { quality: basis.quality, inputImages, breakdown: estimateCollageRenderCost(basis) };
}

/**
 * The estimate for a batch of draft renders at one quality, or null when any
 * board in it has no honest figure — a partial total would read as the whole.
 */
export function estimateBatchDraftCost(
  boards: readonly { collageType: string; referenceCount: number }[],
  quality: string,
): number | null {
  let total = 0;
  for (const board of boards) {
    const cost = stageRenderCost({
      collageType: board.collageType,
      kind: "draft",
      referenceCount: board.referenceCount,
      state: { quality: null, background: null },
      quality,
    });
    if (!cost.breakdown) return null;
    total += cost.breakdown.totalUsd;
  }
  return total;
}
