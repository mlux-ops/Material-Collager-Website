// Pure helpers for batch-rendering ready boards from the Review Boards overview.
// Kept framework-free so selection reconciliation, validation, and bounded
// simultaneous concurrency stay directly unit-testable under node:test.

import { SUNBURST_QUALITY_OPTIONS } from "./render-options.ts";
import { DEFAULT_VARIANTS } from "./variants.ts";

export type BatchStyleOption = {
  key: string;
  label: string;
  summary: string;
};

export type BatchQualityOption = {
  value: string;
  label: string;
};

const STYLE_LABELS: Record<string, string> = {
  A: "Editorial",
  B: "Structured",
  C: "Catalog",
};

const QUALITY_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  auto: "Auto",
};

export const BATCH_STYLE_OPTIONS: BatchStyleOption[] = DEFAULT_VARIANTS.map((variant) => ({
  key: variant.key,
  label: `${STYLE_LABELS[variant.key] ?? variant.composition} (${variant.key})`,
  summary: `${variant.composition} · ${variant.density}`,
}));

export const BATCH_QUALITY_OPTIONS: BatchQualityOption[] = SUNBURST_QUALITY_OPTIONS.map((value) => ({
  value,
  label: QUALITY_LABELS[value] ?? value,
}));

export const DEFAULT_BATCH_STYLE = BATCH_STYLE_OPTIONS[0]?.key ?? "A";
export const DEFAULT_BATCH_QUALITY = "low";
export const BATCH_RENDER_CONCURRENCY = 3;

export function styleLabelFor(variantKey: string): string {
  return BATCH_STYLE_OPTIONS.find((option) => option.key === variantKey)?.label ?? variantKey;
}

export function qualityLabelFor(quality: string): string {
  return BATCH_QUALITY_OPTIONS.find((option) => option.value === quality)?.label ?? quality;
}

/**
 * Drops any board IDs that are no longer ready to render (e.g., hidden, deleted,
 * or stripped of photos) while preserving the remaining selection intact.
 */
export function reconcileSelectedBoardIds(
  selectedIds: ReadonlySet<string>,
  readyBoardIds: readonly string[],
): Set<string> {
  if (selectedIds.size === 0) return new Set();
  const readySet = new Set(readyBoardIds);
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (readySet.has(id)) next.add(id);
  }
  return next;
}

/**
 * Toggles one board ID in the batch selection, ignoring IDs that are not ready.
 */
export function toggleBoardSelection(
  selectedIds: ReadonlySet<string>,
  boardId: string,
  readyBoardIds: readonly string[],
): Set<string> {
  const readySet = new Set(readyBoardIds);
  if (!readySet.has(boardId)) return reconcileSelectedBoardIds(selectedIds, readyBoardIds);
  const next = reconcileSelectedBoardIds(selectedIds, readyBoardIds);
  if (next.has(boardId)) {
    next.delete(boardId);
  } else {
    next.add(boardId);
  }
  return next;
}

/**
 * Adds all provided visible ready board IDs to the current selection.
 */
export function selectReadyBoardIds(
  selectedIds: ReadonlySet<string>,
  visibleReadyBoardIds: readonly string[],
): Set<string> {
  const next = new Set(selectedIds);
  for (const id of visibleReadyBoardIds) next.add(id);
  return next;
}

/**
 * Removes all provided visible ready board IDs from the current selection.
 */
export function deselectReadyBoardIds(
  selectedIds: ReadonlySet<string>,
  visibleReadyBoardIds: readonly string[],
): Set<string> {
  const toRemove = new Set(visibleReadyBoardIds);
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (!toRemove.has(id)) next.add(id);
  }
  return next;
}

export type BatchItemOutcome<R> = { ok: true; value: R } | { ok: false; error: string };

export type BoundedBatchResult<T, R> = {
  /** Started, and the worker resolved. */
  succeeded: { item: T; value: R }[];
  /**
   * Started, and the worker rejected. `afterStop` marks one that rejected after
   * the stop was requested: it had already been sent, so the server may still
   * have finished it — it is not "stopped".
   */
  failed: { item: T; error: string; afterStop?: boolean }[];
  /** Never started, because the stop came first. In input order. */
  notStarted: T[];
  /** Whether the stop was requested before the run finished. */
  aborted: boolean;
};

function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return String(cause || "Render failed.");
}

/**
 * Runs up to `concurrency` async workers simultaneously over `items`, isolating
 * per-item errors. Built for paid renders, so a stop is honoured only where it
 * is safe and every outcome is reported as it happened:
 *
 * - once `signal` is aborted, no NEW item starts; those are `notStarted`;
 * - an item already started is waited for. It still receives the signal, but
 *   whatever its worker does with it, the item lands in `succeeded` if the
 *   worker resolves and in `failed` if it rejects — never dropped and never
 *   reported as stopped, since the server may already have accepted it;
 * - a throwing `onItemStart` / `onItemDone` callback cannot change or lose an
 *   item's outcome, and the returned promise never rejects.
 */
export async function runBoundedBatch<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal?: AbortSignal) => Promise<R>,
  options: {
    signal?: AbortSignal;
    onItemStart?: (item: T, index: number) => void;
    onItemDone?: (item: T, index: number, outcome: BatchItemOutcome<R>) => void;
  } = {},
): Promise<BoundedBatchResult<T, R>> {
  const { signal, onItemStart, onItemDone } = options;
  const succeeded: { item: T; value: R }[] = [];
  const failed: { item: T; error: string; afterStop?: boolean }[] = [];
  const started = new Set<number>();

  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let cursor = 0;

  const lane = async () => {
    while (cursor < items.length && !signal?.aborted) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      started.add(index);
      try {
        onItemStart?.(item, index);
      } catch {
        // A UI callback failing must not stop or lose a paid render.
      }
      let outcome: BatchItemOutcome<R>;
      try {
        outcome = { ok: true, value: await worker(item, index, signal) };
      } catch (cause) {
        outcome = { ok: false, error: errorMessage(cause) };
      }
      if (outcome.ok) {
        succeeded.push({ item, value: outcome.value });
      } else {
        failed.push({ item, error: outcome.error, ...(signal?.aborted ? { afterStop: true } : {}) });
      }
      try {
        onItemDone?.(item, index, outcome);
      } catch {
        // As above: the outcome is already recorded.
      }
    }
  };

  if (items.length) await Promise.all(Array.from({ length: limit }, lane));
  return {
    succeeded,
    failed,
    notStarted: items.filter((_item, index) => !started.has(index)),
    aborted: Boolean(signal?.aborted),
  };
}

export function formatBatchRenderSummary(input: {
  succeededCount: number;
  failedCount: number;
  notStartedCount: number;
  total: number;
  aborted: boolean;
  quality: string;
  variant: string;
  firstError?: string;
}): string {
  const spec = `${styleLabelFor(input.variant)} · ${qualityLabelFor(input.quality)}`;
  const boards = `board${input.total === 1 ? "" : "s"}`;
  const failedPart = input.failedCount ? `, ${input.failedCount} failed` : "";
  if (input.aborted) {
    return `Batch render stopped: ${input.succeededCount} of ${input.total} ${boards} rendered, ${input.notStartedCount} not started${failedPart} (${spec}).`;
  }
  if (input.failedCount === 0) {
    return `Rendered ${input.succeededCount} of ${input.total} ${boards} (${spec}).`;
  }
  const detail = input.firstError ? ` — ${input.firstError}` : "";
  return `Rendered ${input.succeededCount} of ${input.total} ${boards} (${input.failedCount} failed${detail}).`;
}
