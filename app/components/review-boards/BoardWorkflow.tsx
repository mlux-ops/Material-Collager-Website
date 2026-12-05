"use client";

/**
 * The reviewer's studio for one board, inside BoardDrawer.
 *
 * Everything in the settings pane feeds the prompt the model receives, and
 * three of the four feed selectionHash — so a render made before any of them
 * changed is stale and says so. The exception is the hero slot, which
 * reorders the payload rather than changing what is in it.
 *
 * The prompt is shown rather than described. It is built by the app's own
 * buildGenerationPrompt from the same payload a render would send, so what is
 * on screen is what would go out, not a summary of it.
 *
 * It opens any board — empty, still collecting photos, or built:
 * - the items pane fills slots: photos (SlotPhotos, plus a free bulk fetch
 *   from the sheet and each item's own link), an alternate or held-back
 *   substitute swapped in with one click, an item moved to another board,
 *   edited or removed, and an open slot given an existing row or a new one;
 * - the preview pane renders in three stages, Draft → Confirm → Final. Each is
 *   a paid render that waits for the board's saves first. A Confirm builds on
 *   the approved (else picked, else only) draft, a Final on the confirm or
 *   that draft, and each render is judged stale against its own stage.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createBoardSaveQueue } from "@/app/lib/board-save-queue";
import { BoardEditsNotSavedError, flushBoardSaves, registerBoardSaveQueue } from "@/app/lib/board-save-registry";
import { DitherReveal } from "../DitherReveal";
import { CompareStage } from "../CompareStage";
import { RenderClockNote, RenderClockRule, RenderClockTime, useRenderClock } from "../RenderClock";
import { CostFigure } from "../CostEstimate";
import { ReceiptStamp } from "../ReceiptStamp";
import { receiptAnnouncement } from "@/app/lib/render-receipt";
import type { RenderReceiptInput } from "@/app/lib/render-receipt";
import type { RenderKind } from "@/app/lib/autoboard/render-options";
import { DEFAULT_VARIANTS } from "@/app/lib/autoboard/variants";
import type { PreviewBoard } from "@/app/lib/autoboard/preview";
import type { LibraryRow, SlotCandidateSummary } from "@/app/lib/autoboard/types";
import { formatElapsed, renderClockKey } from "@/app/lib/render-clock";
import { describeCostEstimate, formatCostSplit } from "@/app/lib/image-cost";
import { autofillTargets, formatAutofillSummary, runPhotoAutofill } from "@/app/lib/review-board-autofill";
import {
  hasRenderImage,
  isRenderStale,
  pickFeaturedRender,
  pickStageAnchor,
  renderDisplayState,
  renderStateLabel,
  stageRenderCost,
  stageRenderOptions,
  type BoardRender,
} from "@/app/lib/review-board-renders";
import { RowTools, type MoveRowTarget, type Pin } from "./RowTools";
import { SampleBoard } from "./SampleBoard";
import { SlotPhotos, type ProjectPhoto } from "./SlotPhotos";
import styles from "./review-boards.module.css";

export type { BoardRender };

const JSON_HEADERS = { "content-type": "application/json" };

// extractBrand pulls the brand out of the item name but leaves the name intact,
// so rendering both prints "Kohler Kohler Purist Basin Faucet". The brand is
// shown in its own weight; the name drops the prefix it duplicates.
export function withoutBrandPrefix(name: string, brand: string): string {
  if (!brand || !name.toLowerCase().startsWith(brand.toLowerCase())) return name;
  return name.slice(brand.length).trim();
}

export type BoardState = {
  boardId: string;
  instruction: string;
  heroItemId: string | null;
  quality: string | null;
  background: string | null;
  notes: Record<string, string>;
};

// A stable, readable name for a saved render: which board, which draft/final
// pass, which of that pass's variants. The id's own randomness stays out of
// it -- nothing here needs to be unique, only recognizable in a downloads folder.
function renderFilename(boardId: string, render: BoardRender): string {
  return `${boardId}-${render.kind}-${render.variant}.png`;
}

export type BuiltBoard = {
  id: string;
  title: string;
  collageType: string;
  kindLabel: string;
  unitType: string;
  roomLabel: string;
  // rowId is null for an item injected from the tile schedule rather than a row.
  items: {
    slotId: string;
    role: string;
    name: string;
    brand: string;
    sku?: string;
    images: string[];
    rowId: string | null;
    note?: string;
    notes?: string;
  }[];
  state: BoardState;
  selectionHash: string;
  renderOptions: { quality: string; background: string };
  renderOptionsHash: string;
  prompt: string;
  referenceCount: number;
};

// The receipt on the preview stage (ReceiptStamp variant="stage") for a render
// that landed -- or failed -- in this session. boardId ties it to the board it
// was made on (this component is reused when the drawer switches boards);
// renderId is the landed render's id, null for a failure; key re-mounts the
// stamp so each new receipt replays its arrival.
type StageReceipt = {
  boardId: string;
  key: string;
  renderId: string | null;
  receipt: RenderReceiptInput;
};

const QUALITIES = ["low", "medium", "high", "xhigh", "max", "auto"];
const BACKGROUNDS = ["opaque", "transparent"];

// A note is typed a character at a time; a save per keystroke would be a write
// per character. Long enough to coalesce a phrase, short enough that switching
// boards does not lose it — and every pending save is flushed on unmount.
const SAVE_DEBOUNCE_MS = 700;

async function requestJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
  }
  return payload;
}

type Props = {
  projectId: string;
  previewBoard: PreviewBoard;
  /** Null until the board has enough selected photos to be built and rendered. */
  builtBoard: BuiltBoard | null;
  allBoards: PreviewBoard[];
  renders: BoardRender[];
  photosByRow: Map<string, ProjectPhoto[]>;
  projectRows: LibraryRow[];
  pins: Record<string, Pin>;
  overriddenRowIds: Set<string>;
  manualRowIds: Set<string>;
  /** The project has a Smartsheet, whose own photos are the first place Fetch missing photos looks. */
  hasSheet: boolean;
  busy: boolean;
  /**
   * The board is queued or rendering in the overview's batch run. Its stage
   * buttons wait until the batch is done with it, so one press here cannot
   * pay for a second render of a board the batch is already paying for.
   */
  batchLocked: boolean;
  onSaved: () => void | Promise<void>;
  /**
   * Told when a render from this drawer starts and settles, so the board's
   * card can say it is rendering after the drawer closes, and the batch can
   * leave the board out meanwhile.
   */
  onRenderActivity: (boardId: string, active: boolean) => void;
  onPinRow: (rowId: string, pin: Pin | null) => Promise<void>;
  onMoveRow: (rowId: string, target: MoveRowTarget) => Promise<void>;
  onSwapSlot: (board: PreviewBoard, slotId: string, rowId: string) => Promise<void>;
  onAssignRowToSlot: (rowId: string, board: PreviewBoard, slotId: string) => Promise<void>;
  /** Removes the item's row from every board (see RowTools). */
  /** Removes the item's row from every board (see RowTools). */
  onRemoveRow: (rowId: string) => Promise<void>;
  onEditRow: (rowId: string) => void;
  onAddSlotItem: (board: PreviewBoard, slot: { slotId: string; role: string }) => void;
};

export function BoardWorkflow({
  projectId,
  previewBoard,
  builtBoard,
  allBoards,
  renders,
  photosByRow,
  projectRows,
  pins,
  overriddenRowIds,
  manualRowIds,
  hasSheet,
  busy,
  batchLocked,
  onSaved,
  onRenderActivity,
  onPinRow,
  onMoveRow,
  onSwapSlot,
  onAssignRowToSlot,
  onRemoveRow,
  onEditRow,
  onAddSlotItem,
}: Props) {
  const boardId = previewBoard.id;
  // What was typed here and not yet confirmed by a reload; the stored value
  // shows until something is typed, so a board that becomes built while open
  // still shows what the server holds.
  const [draftInstruction, setDraftInstruction] = useState<string | null>(null);
  const [draftNotes, setDraftNotes] = useState<Record<string, string>>({});
  const [showPrompt, setShowPrompt] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // Which stage button is busy: "draft:A", "confirm" or "final".
  const [renderingKey, setRenderingKey] = useState<string | null>(null);
  // A render chosen with View (or one that just landed) for the stage; null
  // shows the board's featured render.
  const [viewedRenderId, setViewedRenderId] = useState<string | null>(null);
  // Elapsed time of the render in flight (app/components/RenderClock.tsx).
  // renderClock.lastElapsedMs holds the duration of the render that last
  // finished successfully; triggerRender's finish() also returns it.
  const renderClock = useRenderClock();
  const { start: startRenderClock, finish: finishRenderClock, stop: stopRenderClock } = renderClock;
  // Null until a render lands or fails in this session; cleared when the next
  // render starts. A saved render merely on display gets no stage receipt.
  const [stageReceipt, setStageReceipt] = useState<StageReceipt | null>(null);
  // The receipt's sentence for screen readers, in the polite status element
  // below. Emptied when a render starts so a repeat sentence is announced again.
  const [receiptNotice, setReceiptNotice] = useState("");
  const failedReceiptCountRef = useRef(0);

  // Fetch missing photos: free tiers only (the sheet's photos, each item's own
  // link). A stop starts nothing new; what was sent finishes.
  const [fetchProgress, setFetchProgress] = useState<{ checked: number; total: number; inFlight: number } | null>(
    null,
  );
  const [fetchStopping, setFetchStopping] = useState(false);
  const [fetchSummary, setFetchSummary] = useState("");
  const [selectingCandidates, setSelectingCandidates] = useState(false);
  const fetchStopRef = useRef(false);

  const onSavedRef = useRef(onSaved);
  useEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);

  // Leaving the board stops the free photo fetch from starting anything new.
  useEffect(() => {
    return () => {
      fetchStopRef.current = true;
    };
  }, []);

  const instruction = draftInstruction ?? builtBoard?.state.instruction ?? "";
  const notes = useMemo(
    () => ({ ...(builtBoard?.state.notes ?? {}), ...draftNotes }),
    [builtBoard?.state.notes, draftNotes],
  );

  // Every edit reaches the server through one queue per board
  // (app/lib/board-save-queue.ts): notes coalesce per slot, writes go out one
  // at a time, and a render waits on flush() so it never starts before what
  // was typed is stored.
  const queue = useMemo(() => {
    const url = `/api/autoboard/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}`;
    // onSavedRef is read only once send() actually runs (on a debounce timer,
    // or from saveNow/flush in an event handler) — never synchronously here
    // while the memo itself is being computed — so a stale closure over
    // onSaved is not possible; the lint rule cannot see that the read is
    // deferred, since it flags any ref reachable from a value built in useMemo.
    // eslint-disable-next-line react-hooks/refs
    return createBoardSaveQueue({
      debounceMs: SAVE_DEBOUNCE_MS,
      onError: (cause) => setError(cause.message),
      send: async (patch) => {
        setSaving(true);
        setError("");
        try {
          const response = await fetch(url, {
            method: "PATCH",
            headers: JSON_HEADERS,
            body: JSON.stringify(patch),
          });
          const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
          if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
        } finally {
          setSaving(false);
        }
        // The patch is stored at this point. A failed reload is reported but is
        // not a failed save, so it must not put the patch back in the queue.
        await Promise.resolve(onSavedRef.current()).catch((cause: unknown) => setError((cause as Error).message));
      },
    });
  }, [projectId, boardId]);

  // Flush on unmount or board switch, so leaving mid-sentence does not
  // discard what was typed. This only covers an actual React unmount (for
  // example switching to a different open board): React runs no effect
  // cleanup on a tab close or reload, so a keystroke right before either of
  // those can still be lost. Going through the queue (rather than firing a
  // separate fetch here) keeps this in the same one-at-a-time order as every
  // other save, instead of racing whatever the queue itself has in flight.
  // The board save registry (app/lib/board-save-registry.ts) runs that flush
  // on cleanup and keeps it tracked until it settles, so a paid render started
  // elsewhere — the overview's batch, a hand-off — waits for it too.
  useEffect(() => registerBoardSaveQueue(projectId, boardId, queue), [projectId, boardId, queue]);

  // The stage shows the render chosen with View, else the board's featured
  // render (furthest stage, approved over picked); before any render exists,
  // the board's own hero reference so the stage is never simply blank. Only a
  // render with an image is ever drawn.
  const featuredRender = useMemo(() => pickFeaturedRender(renders), [renders]);
  const viewedRender = useMemo(
    () => renders.find((render) => render.id === viewedRenderId && hasRenderImage(render)) ?? null,
    [renders, viewedRenderId],
  );
  const stageRender = viewedRender ?? featuredRender;
  // The render the stage render replaced, for the compare split: the newest
  // render with an image made before it. Null when there is none.
  const previousRender = useMemo(() => {
    if (!stageRender) return null;
    return renders
      .filter(
        (render) => render.id !== stageRender.id && hasRenderImage(render) && render.createdAt <= stageRender.createdAt,
      )
      .reduce<BoardRender | null>((a, b) => (a === null || b.createdAt > a.createdAt ? b : a), null);
  }, [renders, stageRender]);

  const bestDraft = useMemo(() => pickStageAnchor(renders, "draft"), [renders]);
  const bestConfirm = useMemo(() => pickStageAnchor(renders, "confirm"), [renders]);
  const finalAnchor = bestConfirm ?? bestDraft;

  // The stage receipt belongs to this board, and a landed one only while the
  // render it describes is the one on the stage (not after it was deleted).
  const ownStageReceipt = stageReceipt !== null && stageReceipt.boardId === boardId ? stageReceipt : null;
  const visibleStageReceipt =
    ownStageReceipt !== null && (ownStageReceipt.renderId === null || ownStageReceipt.renderId === stageRender?.id)
      ? ownStageReceipt
      : null;
  // The compare wipe plays only for a render that landed in this session; a
  // board opened on saved renders shows the comparison at rest.
  const stageLandedHere =
    stageRender !== null && ownStageReceipt !== null && ownStageReceipt.renderId === stageRender.id;

  const selectedSlotPhotos = useMemo(() => {
    const urls: string[] = [];
    for (const slot of previewBoard.slots) {
      const selected = (photosByRow.get(slot.rowId) ?? []).find((photo) => photo.status === "selected");
      if (selected) urls.push(selected.imageUrl);
    }
    return urls;
  }, [previewBoard.slots, photosByRow]);

  const missingPhotoSlots = useMemo(
    () =>
      previewBoard.slots.filter(
        (slot) => !(photosByRow.get(slot.rowId) ?? []).some((photo) => photo.status === "selected"),
      ),
    [previewBoard.slots, photosByRow],
  );

  const slotsWithReadyCandidates = useMemo(
    () =>
      missingPhotoSlots.filter((slot) =>
        (photosByRow.get(slot.rowId) ?? []).some((photo) => photo.status === "candidate"),
      ),
    [missingPhotoSlots, photosByRow],
  );

  const heroImage = builtBoard?.items[0]?.images[0] ?? selectedSlotPhotos[0] ?? null;

  const assignableRows = useMemo(() => {
    const onBoard = new Set(previewBoard.slots.map((slot) => slot.rowId));
    const sameScope: LibraryRow[] = [];
    const otherScope: LibraryRow[] = [];
    for (const row of projectRows) {
      if (onBoard.has(row.rowId)) continue;
      if (
        row.unitType.toLowerCase() === previewBoard.unitType.toLowerCase() &&
        row.roomLabel.toLowerCase() === previewBoard.roomLabel.toLowerCase()
      ) {
        sameScope.push(row);
      } else {
        otherScope.push(row);
      }
    }
    return { sameScope, otherScope };
  }, [projectRows, previewBoard.slots, previewBoard.unitType, previewBoard.roomLabel]);

  // Live estimates per stage (app/lib/review-board-renders.ts, over
  // app/lib/collage-cost.ts). renderBoardDraft (app/lib/autoboard-renders.ts)
  // sends every stage through boardPayload with orientation "default"; a
  // draft at standard resolution, a Confirm as a studio render at standard
  // resolution, a Final at final resolution, Confirm and Final with the
  // approved layout as one more image -- mirrored there, since that server
  // module cannot be imported into the browser. Each stage's quality is the
  // board's saved choice folded over that stage's default. breakdown is null
  // for xhigh/max/auto, shown as "usage-based".
  const stageCosts = useMemo(() => {
    if (!builtBoard) return null;
    const base = {
      collageType: builtBoard.collageType,
      referenceCount: builtBoard.referenceCount,
      state: { quality: builtBoard.state.quality, background: builtBoard.state.background },
    };
    return {
      draft: stageRenderCost({ ...base, kind: "draft" }),
      confirm: stageRenderCost({ ...base, kind: "confirm" }),
      final: stageRenderCost({ ...base, kind: "final" }),
    };
  }, [builtBoard]);

  const fetchMissingPhotos = useCallback(async () => {
    const targets = autofillTargets(
      [previewBoard],
      previewBoard.slots.flatMap((slot) => photosByRow.get(slot.rowId) ?? []),
    );
    if (!targets.length || fetchProgress) return;
    fetchStopRef.current = false;
    setFetchStopping(false);
    setError("");
    setFetchSummary("");
    setFetchProgress({ checked: 0, total: targets.length, inFlight: 0 });
    const endpoint = `/api/autoboard/projects/${encodeURIComponent(projectId)}/photos`;
    try {
      const summary = await runPhotoAutofill({
        targets,
        hasSheet,
        // Free tiers only. The paid web search is the overview's own
        // cost-stating control, or one slot's "Search web (paid)".
        useWebSearch: false,
        post: (body) => requestJson(endpoint, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) }),
        listSelectedRowIds: async () => {
          const payload = await requestJson(endpoint);
          const photos = Array.isArray(payload.photos) ? (payload.photos as ProjectPhoto[]) : [];
          return new Set(photos.filter((photo) => photo.status === "selected").map((photo) => photo.rowId));
        },
        isStopped: () => fetchStopRef.current,
        onProgress: (progress) =>
          setFetchProgress({ checked: progress.checked, total: progress.total, inFlight: progress.inFlight }),
      });
      setFetchSummary(formatAutofillSummary(summary, { paid: false }));
    } finally {
      setFetchProgress(null);
      setFetchStopping(false);
      await Promise.resolve(onSavedRef.current()).catch((cause: unknown) => setError((cause as Error).message));
    }
  }, [previewBoard, photosByRow, fetchProgress, projectId, hasSheet]);

  // Selects the best collected candidate on each slot that has none selected;
  // a slot a person already chose a photo for is never touched.
  const selectTopCandidates = useCallback(async () => {
    if (!slotsWithReadyCandidates.length) return;
    setSelectingCandidates(true);
    setError("");
    try {
      const failures: string[] = [];
      await Promise.all(
        slotsWithReadyCandidates.map(async (slot) => {
          const candidates = (photosByRow.get(slot.rowId) ?? []).filter((photo) => photo.status === "candidate");
          const best =
            candidates.find((photo) => !photo.lowResolution) ??
            [...candidates].sort((a, b) => b.width * b.height - a.width * a.height)[0];
          if (!best) return;
          try {
            await requestJson(`/api/autoboard/photos/${encodeURIComponent(best.id)}`, {
              method: "PATCH",
              headers: JSON_HEADERS,
              body: JSON.stringify({ status: "selected" }),
            });
          } catch (cause) {
            failures.push(`${slot.name || slot.role}: ${(cause as Error).message}`);
          }
        }),
      );
      await Promise.resolve(onSavedRef.current());
      setFetchSummary("");
      if (failures.length) setError(`Not selected — ${failures.join("; ")}`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSelectingCandidates(false);
    }
  }, [slotsWithReadyCandidates, photosByRow]);

  const triggerRender = useCallback(
    async (params: { kind: RenderKind; variant?: string; sourceRenderId?: string; keyLabel: string }) => {
      if (!builtBoard || batchLocked) return;
      setRenderingKey(params.keyLabel);
      setError("");
      setStageReceipt(null);
      setReceiptNotice("");
      onRenderActivity(boardId, true);
      const references = builtBoard.referenceCount;
      // The quality this stage will actually run at: the board's own choice
      // folded over the stage default, finals never below high.
      startRenderClock(renderClockKey("review", params.kind, stageRenderOptions(builtBoard, params.kind).quality));
      // The clock's own startedAt is state, stale inside this closure; a failed
      // receipt's elapsed time is measured from here instead.
      const startedAt = Date.now();
      // sent: the render request went out (the save succeeded). landed: the
      // render is stored. Only a sent-but-not-landed render gets a FAILED
      // receipt -- a failed save sent nothing, so it bills nothing.
      let sent = false;
      let landed = false;
      // An OK response whose body could not be read: the render may well be
      // stored and billed, so it is not stamped FAILED (and no cost is
      // guessed); the parent still reloads so a stored render appears.
      let unreadableOk = false;
      try {
        // The render route builds the prompt from what D1 holds, so an unsaved
        // note or instruction would be missing from a render the reviewer pays
        // for. A save that fails stops the render. flushBoardSaves waits for
        // this drawer's queue and for any flush a just-closed drawer of this
        // same board left in flight.
        try {
          await flushBoardSaves(projectId, boardId);
        } catch (cause) {
          const reason = cause instanceof BoardEditsNotSavedError ? cause.reason : (cause as Error).message;
          throw new Error(`Not rendered: your latest changes could not be saved (${reason}).`);
        }
        sent = true;
        const response = await fetch(
          `/api/autoboard/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}/renders`,
          {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({
              kind: params.kind,
              ...(params.variant ? { variant: params.variant } : {}),
              ...(params.sourceRenderId ? { sourceRenderId: params.sourceRenderId } : {}),
            }),
          },
        );
        const payload = (await response.json().catch(() => null)) as
          | { ok?: boolean; error?: string; render?: BoardRender }
          | null;
        unreadableOk = response.ok && payload === null;
        if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
        landed = true;
        // The render is stored: record its duration now, before the reload
        // below, so the list refresh is not counted as render time.
        const elapsedMs = finishRenderClock();
        // The stored record as the route returned it. Without one -- or with
        // one that has no image -- there is nothing true to stamp or show, so
        // no receipt rather than a guessed one.
        const render = payload.render;
        if (render && typeof render.id === "string" && hasRenderImage(render)) {
          const receipt: RenderReceiptInput = {
            kind: render.kind,
            variant: render.variant,
            quality: render.quality,
            costUsd: render.costUsd,
            elapsedMs,
            references,
          };
          setViewedRenderId(render.id);
          setStageReceipt({ boardId, key: render.id, renderId: render.id, receipt });
          setReceiptNotice(receiptAnnouncement(receipt));
        }
        await onSaved();
      } catch (cause) {
        setError((cause as Error).message);
        if (unreadableOk) {
          // Refresh so a render that was stored shows up; a failed reload
          // leaves the error above in place rather than replacing it.
          await Promise.resolve(onSaved()).catch(() => {});
        } else if (sent && !landed) {
          // The role="alert" error above announces the failure; the polite
          // receipt notice stays empty so it is not announced twice. The
          // visible FAILED strip still lands on the stage. The reload shows
          // the failed record the server kept, if it kept one.
          const receipt: RenderReceiptInput = {
            failed: true,
            kind: params.kind,
            elapsedMs: Date.now() - startedAt,
            references,
          };
          failedReceiptCountRef.current += 1;
          setStageReceipt({ boardId, key: `failed-${failedReceiptCountRef.current}`, renderId: null, receipt });
          await Promise.resolve(onSaved()).catch(() => {});
        }
      } finally {
        // A failed save, a failed render or a thrown fetch: stop without
        // recording (a no-op once finish() has run).
        stopRenderClock();
        setRenderingKey(null);
        onRenderActivity(boardId, false);
      }
    },
    [
      projectId,
      boardId,
      builtBoard,
      batchLocked,
      onSaved,
      onRenderActivity,
      startRenderClock,
      finishRenderClock,
      stopRenderClock,
    ],
  );

  const setRenderStatus = useCallback(
    async (renderId: string, status: string) => {
      setError("");
      try {
        const response = await fetch(`/api/autoboard/renders/${encodeURIComponent(renderId)}`, {
          method: status === "delete" ? "DELETE" : "PATCH",
          headers: JSON_HEADERS,
          body: status === "delete" ? undefined : JSON.stringify({ status }),
        });
        const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
        if (status === "delete" && viewedRenderId === renderId) setViewedRenderId(null);
        await onSaved();
      } catch (cause) {
        setError((cause as Error).message);
      }
    },
    [onSaved, viewedRenderId],
  );

  // The clicked render button's label while it is busy: "Rendering 0:42",
  // ticking. Between finish() and the end of the reload that follows it, the
  // finished time holds still rather than dropping back to a bare label.
  const renderingLabel = () => {
    if (renderClock.startedAt !== null) {
      return (
        <>
          Rendering <RenderClockTime startedAt={renderClock.startedAt} />
        </>
      );
    }
    if (renderClock.lastElapsedMs !== null) return `Rendering ${formatElapsed(renderClock.lastElapsedMs)}`;
    return "Rendering…";
  };

  // The clock's note ("usually about 0:50") beside the stage that is rendering.
  const clockNote =
    renderClock.startedAt !== null && renderClock.typicalMs !== null ? (
      <>
        {" · "}
        <RenderClockNote startedAt={renderClock.startedAt} typicalMs={renderClock.typicalMs} />
      </>
    ) : null;

  const minPhotosRequired = previewBoard.custom ? 1 : 2;
  const neededPhotos = Math.max(0, minPhotosRequired - selectedSlotPhotos.length);
  const totalSlots = previewBoard.slots.length + previewBoard.unfilledSlots.length;
  const renderLocked = Boolean(renderingKey) || batchLocked;
  const confirmQuality = builtBoard ? stageRenderOptions(builtBoard, "confirm").quality : "";
  const finalQuality = builtBoard ? stageRenderOptions(builtBoard, "final").quality : "";

  return (
    <div className={styles.workflowGrid}>
      {/* Settings: readiness, and everything that feeds the prompt but is not itself an item. */}
      <div className={styles.workflowSettings}>
        <div className={styles.readinessBox}>
          <span className={styles.label}>Board status</span>
          <span className={styles.readinessLine}>
            <span
              className={`${styles.dot} ${
                builtBoard ? styles.dotFilled : previewBoard.slots.length ? styles.dotNeedsPhoto : styles.dotOptional
              }`}
              aria-hidden="true"
            />
            <span>
              {builtBoard
                ? "Ready to render"
                : previewBoard.slots.length === 0
                  ? "Empty board"
                  : `Needs ${neededPhotos} more photo${neededPhotos === 1 ? "" : "s"}`}
            </span>
          </span>
          <span className={styles.workflowMeta}>
            {previewBoard.slots.length}
            {totalSlots ? `/${totalSlots}` : ""} slots · {selectedSlotPhotos.length} selected photo
            {selectedSlotPhotos.length === 1 ? "" : "s"}
          </span>
        </div>

        {builtBoard ? (
          <>
            <div className={styles.field}>
              <label className={styles.label} htmlFor={`instruction-${boardId}`}>
                Board instruction
              </label>
              <textarea
                id={`instruction-${boardId}`}
                className={styles.textarea}
                rows={4}
                value={instruction}
                placeholder="Warmer metals throughout; keep the tile cool."
                onChange={(event) => {
                  setDraftInstruction(event.target.value);
                  queue.saveSoon({ instruction: event.target.value });
                }}
              />
            </div>

            <div className={styles.field}>
              <span className={styles.label}>Render options</span>
              <select
                className={styles.select}
                aria-label="Render quality"
                value={builtBoard.state.quality ?? ""}
                onChange={(event) => void queue.saveNow({ quality: event.target.value })}
              >
                <option value="">quality: stage default (low / medium / high)</option>
                {QUALITIES.map((quality) => (
                  <option key={quality} value={quality}>
                    quality: {quality}
                  </option>
                ))}
              </select>
              <select
                className={styles.select}
                aria-label="Background"
                value={builtBoard.state.background ?? ""}
                onChange={(event) => void queue.saveNow({ background: event.target.value })}
              >
                <option value="">background: opaque</option>
                {BACKGROUNDS.map((background) => (
                  <option key={background} value={background}>
                    background: {background}
                  </option>
                ))}
              </select>
              <select
                className={styles.select}
                aria-label="Hero slot"
                value={builtBoard.state.heroItemId ?? ""}
                onChange={(event) => void queue.saveNow({ heroItemId: event.target.value })}
              >
                <option value="">hero: by board type</option>
                {builtBoard.items.map((item) => (
                  <option key={item.slotId} value={item.slotId}>
                    hero: {item.slotId}
                  </option>
                ))}
              </select>
            </div>

            <button type="button" className={styles.photoAction} onClick={() => setShowPrompt((open) => !open)}>
              {showPrompt ? "Hide prompt" : "Show prompt"}
            </button>
            {showPrompt ? <pre className={styles.prompt}>{builtBoard.prompt}</pre> : null}

            <span className={styles.workflowMeta}>
              {builtBoard.referenceCount} references · {builtBoard.renderOptions.quality}/{confirmQuality}/
              {finalQuality} · {builtBoard.renderOptions.background} · {builtBoard.selectionHash.slice(0, 8)}
              {saving ? " · saving…" : ""}
            </span>
          </>
        ) : (
          <div className={styles.field}>
            <p className={styles.help}>
              {previewBoard.custom
                ? "Select at least one slot photo to unlock Draft, Confirm and Final rendering on this custom board."
                : "Rendering and the prompt controls unlock once at least two slots have a selected photo. Use Fetch missing photos, or add photos slot by slot."}
            </p>
          </div>
        )}
      </div>

      {/* Items: filled slots (photos, swaps, move, edit, note) and open slots. */}
      <div className={styles.workflowItems}>
        <div className={styles.drawerPaneHead}>
          <span className={styles.label}>Filled slots ({previewBoard.slots.length})</span>
          <div className={styles.actions}>
            {fetchProgress ? (
              <button
                type="button"
                className={styles.secondary}
                disabled={fetchStopping}
                onClick={() => {
                  fetchStopRef.current = true;
                  setFetchStopping(true);
                }}
              >
                {fetchStopping
                  ? `Stopping — ${fetchProgress.inFlight} still finishing`
                  : `Stop (${fetchProgress.checked}/${fetchProgress.total})`}
              </button>
            ) : missingPhotoSlots.length > 0 ? (
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy || selectingCandidates}
                onClick={() => void fetchMissingPhotos()}
                title="Reads the sheet's own photos and each item's product link. Free: no web search is sent."
              >
                Fetch missing photos ({missingPhotoSlots.length})
              </button>
            ) : null}

            {!fetchProgress && slotsWithReadyCandidates.length > 0 ? (
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy || selectingCandidates}
                onClick={() => void selectTopCandidates()}
                title="Selects the sharpest collected candidate on each slot that has no photo selected"
              >
                {selectingCandidates ? "Selecting…" : `Select top candidates (${slotsWithReadyCandidates.length})`}
              </button>
            ) : null}

            {previewBoard.collageType === "lighting_collage" ? (
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy}
                onClick={() => onAddSlotItem(previewBoard, { slotId: "light_fixture", role: "light fixture" })}
              >
                + Add fixture
              </button>
            ) : null}
          </div>
        </div>

        {fetchSummary ? (
          <p className={styles.help} role="status">
            {fetchSummary}
          </p>
        ) : null}

        {previewBoard.slots.length === 0 ? (
          <p className={styles.help}>No items on this board yet. Fill a slot below or add a new item.</p>
        ) : (
          <ul className={styles.drawerSlotList}>
            {previewBoard.slots.map((slot) => {
              const rowPhotos = photosByRow.get(slot.rowId) ?? [];
              const selectedPhoto = rowPhotos.find((photo) => photo.status === "selected");
              const isBuiltItem = builtBoard?.items.some((item) => item.slotId === slot.slotId) ?? false;
              return (
                <li key={slot.slotId} className={styles.drawerSlotCard}>
                  <div className={styles.drawerSlotTop}>
                    <span
                      className={`${styles.dot} ${selectedPhoto ? styles.dotFilled : styles.dotNeedsPhoto}`}
                      aria-hidden="true"
                    />
                    <div className={styles.drawerSlotHeading}>
                      <span className={styles.slotName}>
                        {slot.brand ? <strong>{slot.brand}</strong> : null}
                        {slot.brand ? " " : ""}
                        {withoutBrandPrefix(slot.name, slot.brand)}
                        {slot.tier ? <span className={styles.tier}>{slot.tier}</span> : null}
                      </span>
                      <span className={styles.slotMeta}>
                        {slot.slotId}
                        {slot.sku ? ` · ${slot.sku}` : ""}
                        {slot.qty > 1 ? ` · qty ${slot.qty}` : ""}
                        {slot.pinned ? <span className={styles.pinTag}> · pinned</span> : null}
                        {overriddenRowIds.has(slot.rowId) ? <span className={styles.pinTag}> · edited</span> : null}
                        {manualRowIds.has(slot.rowId) ? <span className={styles.pinTag}> · added by hand</span> : null}
                      </span>
                    </div>
                  </div>

                  <RowTools
                    rowId={slot.rowId}
                    roomLabel={previewBoard.roomLabel}
                    currentBoardId={boardId}
                    pin={pins[slot.rowId]}
                    boards={allBoards}
                    busy={busy || saving}
                    onPin={onPinRow}
                    onMove={onMoveRow}
                    onEdit={onEditRow}
                    onRemove={onRemoveRow}
                  />

                  {slot.candidates && slot.candidates.length > 0 ? (
                    <SlotCandidatesSwap
                      candidates={slot.candidates}
                      busy={busy || saving}
                      onSwap={(rowId) => onSwapSlot(previewBoard, slot.slotId, rowId)}
                    />
                  ) : null}

                  {builtBoard && isBuiltItem ? (
                    <input
                      id={`note-${boardId}-${slot.slotId}`}
                      className={styles.noteInput}
                      value={notes[slot.slotId] ?? ""}
                      placeholder={`Note for ${slot.name || slot.role}`}
                      aria-label={`Note for ${slot.name || slot.role}`}
                      onChange={(event) => {
                        setDraftNotes((current) => ({ ...current, [slot.slotId]: event.target.value }));
                        queue.saveSoon({ notes: { [slot.slotId]: event.target.value } });
                      }}
                    />
                  ) : null}

                  <SlotPhotos
                    projectId={projectId}
                    rowId={slot.rowId}
                    itemName={slot.name}
                    brand={slot.brand}
                    sku={slot.sku}
                    role={slot.role}
                    reference={slot.reference}
                    photos={rowPhotos}
                    onChanged={onSaved}
                  />
                </li>
              );
            })}
          </ul>
        )}

        {previewBoard.unfilledSlots.length ? (
          <div className={styles.unfilledSection}>
            <span className={styles.label}>Open slots ({previewBoard.unfilledSlots.length})</span>
            <ul className={styles.unfilledList}>
              {previewBoard.unfilledSlots.map((slot) => (
                <li key={slot.slotId} className={styles.unfilledRowWrap}>
                  <div className={styles.unfilledRow}>
                    <div className={styles.unfilledInfo}>
                      <span
                        className={`${styles.dot} ${slot.required ? styles.dotRequired : styles.dotOptional}`}
                        aria-hidden="true"
                      />
                      <div className={styles.slotBody}>
                        <span className={`${styles.slotName} ${styles.slotNameEmpty}`}>
                          <span className={styles.visuallyHidden}>
                            {slot.required ? "Required, still empty: " : "Optional, still empty: "}
                          </span>
                          {slot.role}
                        </span>
                        <span className={styles.slotMeta}>
                          {slot.slotId} · {slot.required ? "required" : "optional"}
                        </span>
                      </div>
                    </div>
                    <div className={styles.unfilledActions}>
                      {assignableRows.sameScope.length || assignableRows.otherScope.length ? (
                        <select
                          className={styles.select}
                          aria-label={`Assign an existing item to ${slot.role}`}
                          value=""
                          disabled={busy}
                          onChange={(event) => {
                            const rowId = event.target.value;
                            if (!rowId) return;
                            void onAssignRowToSlot(rowId, previewBoard, slot.slotId);
                          }}
                        >
                          <option value="">Assign existing…</option>
                          {assignableRows.sameScope.length ? (
                            <optgroup label={`In ${previewBoard.unitType} · ${previewBoard.roomLabel}`}>
                              {assignableRows.sameScope.map((row) => (
                                <option key={row.rowId} value={row.rowId}>
                                  {row.itemName}
                                  {row.sku ? ` (${row.sku})` : ""}
                                </option>
                              ))}
                            </optgroup>
                          ) : null}
                          {assignableRows.otherScope.length ? (
                            <optgroup label="Move from another room or unit">
                              {assignableRows.otherScope.map((row) => (
                                <option key={row.rowId} value={row.rowId}>
                                  {row.itemName} — {row.unitType} · {row.roomLabel}
                                </option>
                              ))}
                            </optgroup>
                          ) : null}
                        </select>
                      ) : null}
                      <button
                        type="button"
                        className={styles.photoAction}
                        disabled={busy}
                        onClick={() => onAddSlotItem(previewBoard, slot)}
                      >
                        + New item
                      </button>
                    </div>
                  </div>
                  {slot.candidates && slot.candidates.length > 0 ? (
                    <SlotCandidatesSwap
                      candidates={slot.candidates}
                      busy={busy || saving}
                      defaultOpen
                      onSwap={(rowId) => onSwapSlot(previewBoard, slot.slotId, rowId)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {/* Preview: the same dithered reveal the generator page uses, the
          three-stage render rail, and the strip of renders it produces. */}
      <div className={styles.workflowPreview}>
        {builtBoard ? (
          <>
            <div className={styles.previewStage}>
              {renderingKey ? (
                <DitherReveal
                  className={styles.previewDither}
                  style={{ height: "100%" }}
                  src={stageRender?.imageUrl ?? heroImage ?? ""}
                  alt="Rendering the board"
                />
              ) : stageRender ? (
                previousRender ? (
                  // Two or more renders with an image: the one on the stage
                  // over the one before it. The wipe plays only for a render
                  // that landed in this session.
                  <CompareStage
                    previous={{
                      src: previousRender.imageUrl,
                      alt: `${previewBoard.title} previous render, ${previousRender.kind} ${previousRender.variant}`,
                    }}
                    current={{
                      src: stageRender.imageUrl,
                      alt: `${previewBoard.title} ${stageRender.kind} render, style ${stageRender.variant}`,
                    }}
                    arrivalKey={stageRender.id}
                    playArrival={stageLandedHere}
                  />
                ) : (
                  <DitherReveal
                    // Prefixed: the receipt stamp below is a sibling keyed by the
                    // same render id.
                    key={`reveal-${stageRender.id}`}
                    className={styles.previewDither}
                    style={{ height: "100%" }}
                    src={stageRender.imageUrl}
                    alt={`${previewBoard.title} ${stageRender.kind} render, style ${stageRender.variant}`}
                    progress={1}
                  />
                )
              ) : heroImage ? (
                // eslint-disable-next-line @next/next/no-img-element -- see SlotPhotos
                <img className={styles.previewImage} src={heroImage} alt="" />
              ) : (
                <span className={styles.previewEmpty}>No reference photo yet</span>
              )}
              {renderClock.startedAt !== null ? (
                <RenderClockRule startedAt={renderClock.startedAt} typicalMs={renderClock.typicalMs} />
              ) : null}
              {/* Bottom edge, above the image (z-index 2 in ReceiptStamp.module.css);
                  the compare chips sit in the top corners. */}
              {visibleStageReceipt ? (
                <ReceiptStamp key={visibleStageReceipt.key} variant="stage" receipt={visibleStageReceipt.receipt} />
              ) : null}
            </div>

            <SampleBoard
              board={builtBoard}
              composed={stageRender && !isRenderStale(builtBoard, stageRender) ? stageRender.imageUrl : undefined}
            />

            {/* The three paid stages. Each button is its own render, so a render
                already in flight disables every one of them (no accidental
                concurrent spend) — the clicked one reads "Rendering 0:42", the
                rest just go inert — and so does this board being in the
                overview's batch run. */}
            <div className={styles.renderStagesBox} role="group" aria-label="Render stages">
              <div className={styles.renderStageRow}>
                <div className={styles.renderStageInfo}>
                  <span className={styles.label}>01. Draft</span>
                  {/* Named plainly rather than buried: these are the controls on
                      the page that cost money, and a draft's bill is dominated
                      by its reference count, not its quality tier (CLAUDE.md).
                      Outside a render it carries the estimate's input/output
                      split; while one runs it goes back to the plain count
                      beside the clock's note. */}
                  <span className={styles.workflowMeta}>
                    {renderClock.startedAt === null && stageCosts?.draft.breakdown && builtBoard.referenceCount > 0 ? (
                      formatCostSplit(builtBoard.referenceCount, stageCosts.draft.breakdown, { perStyle: true })
                    ) : (
                      <>
                        spends on {builtBoard.referenceCount} reference{builtBoard.referenceCount === 1 ? "" : "s"} per
                        style
                      </>
                    )}
                    {renderingKey?.startsWith("draft:") ? clockNote : null}
                  </span>
                </div>
                <div className={styles.actions}>
                  {/* One button per board style (A/B/C: DEFAULT_VARIANTS in
                      autoboard/variants.ts) — same composition options the CLI's
                      batch render offers, varying only composition/density per the
                      standing rule that lighting and styling stay fixed. */}
                  {DEFAULT_VARIANTS.map((variant) => {
                    const keyLabel = `draft:${variant.key}`;
                    const isBusy = renderingKey === keyLabel;
                    // The figure follows the label in the flow (these buttons size to
                    // their content). The busy button drops it, and its aria-label,
                    // so "Rendering 0:42" is what it shows and what it is called.
                    const showCost = !isBusy && builtBoard.referenceCount > 0;
                    const usd = stageCosts?.draft.breakdown?.totalUsd ?? null;
                    return (
                      <button
                        key={variant.key}
                        type="button"
                        className={styles.primary}
                        disabled={renderLocked || !builtBoard.referenceCount}
                        onClick={() => void triggerRender({ kind: "draft", variant: variant.key, keyLabel })}
                        title={`${variant.composition}, ${variant.density} spacing`}
                        aria-label={showCost ? `Draft ${variant.key}, ${describeCostEstimate(usd)}` : undefined}
                      >
                        {isBusy ? renderingLabel() : `Draft ${variant.key}`}
                        {showCost ? <CostFigure usd={usd} placement="inline" /> : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={styles.renderStageRow}>
                <div className={styles.renderStageInfo}>
                  <span className={styles.label}>02. Confirm</span>
                  <span className={styles.workflowMeta}>
                    {bestDraft ? (
                      <>
                        From Draft {bestDraft.variant} at {confirmQuality}
                        {renderClock.startedAt === null && stageCosts?.confirm.breakdown
                          ? ` · ${formatCostSplit(builtBoard.referenceCount, stageCosts.confirm.breakdown, { extra: "draft" })}`
                          : ""}
                      </>
                    ) : (
                      "Pick or approve a Draft below to unlock"
                    )}
                    {renderingKey === "confirm" ? clockNote : null}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.secondary}
                  disabled={renderLocked || !bestDraft || !builtBoard.referenceCount}
                  onClick={() =>
                    bestDraft &&
                    void triggerRender({ kind: "confirm", sourceRenderId: bestDraft.id, keyLabel: "confirm" })
                  }
                  aria-label={
                    renderingKey !== "confirm" && bestDraft
                      ? `Render Confirm, ${describeCostEstimate(stageCosts?.confirm.breakdown?.totalUsd ?? null)}`
                      : undefined
                  }
                >
                  {renderingKey === "confirm" ? renderingLabel() : "Render Confirm"}
                  {renderingKey !== "confirm" && bestDraft ? (
                    <CostFigure usd={stageCosts?.confirm.breakdown?.totalUsd ?? null} placement="inline" />
                  ) : null}
                </button>
              </div>

              <div className={styles.renderStageRow}>
                <div className={styles.renderStageInfo}>
                  <span className={styles.label}>03. Final</span>
                  <span className={styles.workflowMeta}>
                    {finalAnchor ? (
                      <>
                        From {finalAnchor.kind === "confirm" ? "Confirm" : "Draft"} {finalAnchor.variant} at{" "}
                        {finalQuality}, full resolution
                        {renderClock.startedAt === null && stageCosts?.final.breakdown
                          ? ` · ${formatCostSplit(builtBoard.referenceCount, stageCosts.final.breakdown, { extra: finalAnchor.kind })}`
                          : ""}
                      </>
                    ) : (
                      "Needs a picked or approved Draft or Confirm"
                    )}
                    {renderingKey === "final" ? clockNote : null}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.secondary}
                  disabled={renderLocked || !finalAnchor || !builtBoard.referenceCount}
                  onClick={() =>
                    finalAnchor &&
                    void triggerRender({ kind: "final", sourceRenderId: finalAnchor.id, keyLabel: "final" })
                  }
                  aria-label={
                    renderingKey !== "final" && finalAnchor
                      ? `Render Final, ${describeCostEstimate(stageCosts?.final.breakdown?.totalUsd ?? null)}`
                      : undefined
                  }
                >
                  {renderingKey === "final" ? renderingLabel() : "Render Final"}
                  {renderingKey !== "final" && finalAnchor ? (
                    <CostFigure usd={stageCosts?.final.breakdown?.totalUsd ?? null} placement="inline" />
                  ) : null}
                </button>
              </div>
            </div>

            {renderingKey ? (
              <p className={styles.help}>
                Closing this drawer does not stop the render: it finishes, is billed, and lands on the board&apos;s card.
              </p>
            ) : batchLocked ? (
              <p className={styles.help}>
                This board is in the running batch render; its stage buttons unlock once the batch is done with it.
              </p>
            ) : null}

            {stageRender ? (
              <div className={styles.workflowRow}>
                <span className={styles.workflowMeta}>
                  Showing {stageRender.kind} {stageRender.variant} · {stageRender.quality}
                  {isRenderStale(builtBoard, stageRender) ? " · stale" : ""}
                </span>
                <a className={styles.photoAction} href={stageRender.imageUrl} target="_blank" rel="noreferrer">
                  Open full size
                </a>
                <a
                  className={styles.photoAction}
                  href={stageRender.imageUrl}
                  download={renderFilename(boardId, stageRender)}
                >
                  Download
                </a>
              </div>
            ) : null}
          </>
        ) : (
          <div className={styles.previewStage}>
            {heroImage ? (
              // eslint-disable-next-line @next/next/no-img-element -- see SlotPhotos
              <img className={styles.previewImage} src={heroImage} alt="" />
            ) : (
              <span className={styles.previewEmpty}>
                {previewBoard.custom
                  ? "Select one slot photo to preview and render this board."
                  : selectedSlotPhotos.length === 0
                    ? "Select photos for two slots to preview and render this board."
                    : "One photo selected — select one more to unlock rendering."}
              </span>
            )}
          </div>
        )}

        {renders.length ? (
          <ul className={styles.renderStrip}>
            {renders.map((render) => {
              const state = renderDisplayState(render);
              if (state !== "image") {
                // No image behind it: in progress, or failed after the request
                // may have reached the image API. Never drawn, never offered
                // for pick or approve; a failed record can be deleted.
                return (
                  <li key={render.id} className={styles.renderCell}>
                    <div
                      className={`${styles.renderPlaceholder} ${state === "failed" ? styles.renderPlaceholderFailed : ""}`}
                    >
                      <span className={styles.renderPlaceholderText}>{renderStateLabel(render)}</span>
                    </div>
                    <span className={styles.photoMeta}>
                      <ReceiptStamp
                        variant="inline"
                        className={styles.renderReceipt}
                        receipt={{
                          kind: render.kind,
                          variant: render.variant,
                          quality: render.quality,
                          costUsd: render.costUsd,
                          failed: state === "failed",
                        }}
                      />
                    </span>
                    {state === "failed" ? (
                      <div className={styles.photoActions}>
                        <button
                          type="button"
                          className={styles.photoAction}
                          aria-label={`Delete the failed ${render.kind} ${render.variant} record`}
                          onClick={() => void setRenderStatus(render.id, "delete")}
                        >
                          Delete
                        </button>
                      </div>
                    ) : null}
                  </li>
                );
              }
              // A render made before the board changed is not "an older
              // version" — it no longer shows what the board says
              // (renderRecordIsStale's two comparisons, against its own stage).
              const stale = isRenderStale(builtBoard, render);
              return (
                <li key={render.id} className={styles.renderCell}>
                  <button
                    type="button"
                    className={styles.photoPick}
                    aria-pressed={render.status !== "candidate"}
                    aria-label={`${render.status === "candidate" ? "Pick" : "Release"} ${render.kind} ${render.variant}`}
                    onClick={() => {
                      setViewedRenderId(render.id);
                      void setRenderStatus(render.id, render.status === "candidate" ? "picked" : "candidate");
                    }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- see SlotPhotos */}
                    <img className={styles.renderImage} src={render.imageUrl} alt="" loading="lazy" />
                    <span className={styles.photoMeta}>
                      <ReceiptStamp
                        variant="inline"
                        className={styles.renderReceipt}
                        receipt={{
                          kind: render.kind,
                          variant: render.variant,
                          quality: render.quality,
                          costUsd: render.costUsd,
                        }}
                      />
                      {stale ? <span className={styles.photoWarn}> stale</span> : null}
                      {render.status === "picked" ? " · picked" : ""}
                      {render.status === "approved" ? " · approved" : ""}
                    </span>
                  </button>
                  <div className={styles.photoActions}>
                    <button type="button" className={styles.photoAction} onClick={() => setViewedRenderId(render.id)}>
                      View
                    </button>
                    <a className={styles.photoAction} href={render.imageUrl} target="_blank" rel="noreferrer">
                      Open
                    </a>
                    <a className={styles.photoAction} href={render.imageUrl} download={renderFilename(boardId, render)}>
                      Save
                    </a>
                    <button
                      type="button"
                      className={styles.photoAction}
                      onClick={() => void setRenderStatus(render.id, "approved")}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className={styles.photoAction}
                      onClick={() => void setRenderStatus(render.id, "delete")}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
        {error ? (
          <p className={styles.photoError} role="alert">
            {error}
          </p>
        ) : null}
        {/* Always mounted, so the receipt sentence is announced when it is
            set; holds no clock readout (those are role="timer"). */}
        <p className={styles.visuallyHidden} role="status" aria-live="polite">
          {receiptNotice}
        </p>
      </div>
    </div>
  );
}

/** One click swaps a slot's winner for a competing alternate or a held-back substitute. */
export function SlotCandidatesSwap({
  candidates,
  busy,
  defaultOpen = false,
  onSwap,
}: {
  candidates: SlotCandidateSummary[];
  busy: boolean;
  defaultOpen?: boolean;
  onSwap: (rowId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className={styles.slotCandidatesBox}>
      <button
        type="button"
        className={styles.inlineLink}
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {candidates.length} alternate{candidates.length === 1 ? "" : "s"} on this slot · {open ? "Hide" : "Swap"}
      </button>
      {open ? (
        <ul className={styles.slotCandidateList}>
          {candidates.map((cand) => (
            <li key={cand.rowId} className={styles.slotCandidateRow}>
              <div className={styles.slotCandidateInfo}>
                <span className={styles.slotCandidateName}>{cand.itemName}</span>
                <span className={styles.slotMeta}>
                  {cand.kind === "substitute" ? "held-back substitute" : "competing match"}
                  {cand.sku ? ` · ${cand.sku}` : ""}
                </span>
              </div>
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy}
                onClick={() => void onSwap(cand.rowId)}
              >
                Use this item
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
