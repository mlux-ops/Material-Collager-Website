"use client";

/**
 * ReviewBoards — /review-boards
 * -----------------------------
 * Point this at a project's Smartsheet (or a CSV, or nothing at all), pick the
 * subsection of items you want boards for, and it stores the result as a
 * project you can switch back to.
 *
 * The overview shows every board the rows propose, not only the rendered
 * ones, because boards cannot actually be built until their reference photos
 * exist — buildBoards drops any item whose resolver returns nothing — so this
 * is the step that says which rows need a photo before anything can be
 * rendered. A board with enough chosen photos is Ready: its card can be ticked
 * for a batch draft render, and it opens in the drawer for the three stages.
 *
 * The rules are not reimplemented here. Slot matching, board identity and the
 * substitute hold-back all come from app/lib/autoboard, the same core the CLI
 * runs, so a board previewed here and a board planned on the operator's machine
 * agree by construction (docs/autoboard-shared-core.md).
 *
 * Paid work started here — the batch render, and the web search for photos —
 * states its count and cost and waits for a second press before anything is
 * sent. Stop only keeps further requests from starting: a request already sent
 * finishes and may be billed, so none carries an abort signal, and neither a
 * project switch nor leaving the page cancels one.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  BATCH_QUALITY_OPTIONS,
  BATCH_RENDER_CONCURRENCY,
  BATCH_STYLE_OPTIONS,
  DEFAULT_BATCH_QUALITY,
  DEFAULT_BATCH_STYLE,
  deselectReadyBoardIds,
  formatBatchRenderSummary,
  qualityLabelFor,
  reconcileSelectedBoardIds,
  runBoundedBatch,
  selectReadyBoardIds,
  styleLabelFor,
  toggleBoardSelection,
} from "@/app/lib/autoboard/batch-render";
import { BOARD_KIND_LABELS } from "@/app/lib/autoboard/match";
import { filterProposedBoards, type BoardsPreview, type PreviewBoard } from "@/app/lib/autoboard/preview";
import type { RowOverride } from "@/app/lib/autoboard/row-edits";
import type { CollageType, CustomBoardDef, LibraryRow } from "@/app/lib/autoboard/types";
import { usePrintInLater } from "@/app/hooks/usePrintInLater";
import { BoardEditsNotSavedError, flushBoardSaves } from "@/app/lib/board-save-registry";
import { formatUsd } from "@/app/lib/image-cost";
import { printInClass } from "@/app/lib/print-in";
import {
  autofillTargets,
  formatAutofillSummary,
  paidSearchPlan,
  runPhotoAutofill,
  type AutofillProgress,
} from "@/app/lib/review-board-autofill";
import {
  estimateBatchDraftCost,
  hasRenderImage,
  isRenderStale,
  pickFeaturedRender,
  renderDisplayState,
} from "@/app/lib/review-board-renders";
import { RouteReady } from "../RouteReady";
import { SiteNavigation } from "../SiteNavigation";
import { AddRowDialog, type PrefillPin } from "./AddRowDialog";
import { BoardDrawer } from "./BoardDrawer";
import { SlotCandidatesSwap, withoutBrandPrefix, type BoardRender, type BuiltBoard } from "./BoardWorkflow";
import { EditRowDialog } from "./EditRowDialog";
import { DuplicateBoardDialog, NewBoardDialog, type ExistingBoard } from "./NewBoardDialog";
import { RowTools, type MoveRowTarget, type Pin } from "./RowTools";
import { SlotPhotos, type ProjectPhoto } from "./SlotPhotos";
import { SmartsheetImportDialog } from "./SmartsheetImportDialog";
import styles from "./review-boards.module.css";

type Project = {
  id: string;
  name: string;
  sheetId: string;
  source: string;
  filter: { unitTypes?: string[]; rooms?: string[] };
  rowCount: number;
  boardCount: number;
  createdAt: number;
  updatedAt: number;
};

// A row as it was when removed: enough to name it in the Removed list and to
// restore it, whatever the sheet has said since.
type RemovedRow = { rowId: string; itemName: string; unitType: string; roomLabel: string; sku: string };

// A board as it was when removed: enough to name it in the Removed list.
type RemovedBoard = { id: string; title: string; unitType: string; roomLabel: string; kindLabel: string };

// The reviewer's edits on top of the sheet's rows (app/lib/autoboard/row-edits.ts).
type ProjectEdits = {
  removed: RemovedRow[];
  removedBoards: RemovedBoard[];
  pins: Record<string, Pin>;
  manualRowIds: string[];
  overrides: Record<string, RowOverride>;
  boardTitles: Record<string, string>;
  customBoards?: Record<string, CustomBoardDef>;
};

type ProjectDetail = Project & {
  rows: LibraryRow[];
  preview: BoardsPreview;
  edits: ProjectEdits;
};

// The boards that actually exist: buildBoards run over the photos a person
// selected. A row with no selected photo yields no images, so its slot is empty
// here and recorded in built.gaps — the same thing that happens on the CLI when
// a library folder is empty.
type Built = { boards: BuiltBoard[]; gaps: { imagelessItems: { slotId: string; itemName: string }[] } };

type View = "boards" | "slots" | "unplaced";

type AddContext = {
  unitType: string;
  room: string;
  pin: PrefillPin | null;
};

type AutofillRun = {
  projectId: string;
  /** Set only by the explicit, cost-stating web-search control. */
  paid: boolean;
  stopping: boolean;
  progress: AutofillProgress;
};

// What the batch confirm states, frozen when it opened: the boards, style and
// quality its Render button sends are exactly the ones it showed.
type BatchConfirm = {
  projectId: string;
  boardIds: string[];
  titles: Record<string, string>;
  variant: string;
  quality: string;
  estimateUsd: number | null;
  /** Selected boards left out because a render from their drawer is still running. */
  skippedRendering: number;
};

type BatchRun = {
  projectId: string;
  projectName: string;
  total: number;
  /** Not started yet. */
  queued: ReadonlySet<string>;
  /** Sent, not answered yet. */
  rendering: ReadonlySet<string>;
  done: number;
  failed: number;
  stopping: boolean;
  quality: string;
  variant: string;
};

type BatchResult = {
  projectId: string;
  text: string;
  isError: boolean;
  failed: Record<string, string>;
  notStarted: ReadonlySet<string>;
};

type BatchCardState = { state: "queued" | "rendering" | "notStarted" | "failed"; error?: string };

function drawerKey(projectId: string, boardId: string): string {
  return `${projectId}\u0000${boardId}`;
}

function autofillStatusText(run: AutofillRun): string {
  const { phase, checked, total, inFlight } = run.progress;
  if (run.stopping) {
    return `Stopping photo autofill — ${inFlight} request${inFlight === 1 ? "" : "s"} still finishing${
      run.paid ? " (a web search already sent may be billed)" : ""
    }; ${checked} of ${total} rows checked.`;
  }
  const what =
    phase === "sheet"
      ? "Reading the sheet’s photos"
      : phase === "links"
        ? "Reading product links"
        : "Reading product links, then searching the web (paid) for rows still empty";
  return `${what}… ${checked} of ${total} rows checked.`;
}

const JSON_HEADERS = { "content-type": "application/json" };

const BOARD_KINDS = Object.keys(BOARD_KIND_LABELS) as CollageType[];

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const payload = (await response.json().catch(() => null)) as
    | ({ ok: boolean; error?: string } & Record<string, unknown>)
    | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error ?? `Request failed with HTTP ${response.status}.`);
  }
  return payload as T;
}

function toggleValue<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function distinctSorted(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

export function ReviewBoards() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  const [photos, setPhotos] = useState<ProjectPhoto[]>([]);
  const [renders, setRenders] = useState<BoardRender[]>([]);
  const [view, setView] = useState<View>("boards");

  // Filter bar state (scoped to the active project)
  const [search, setSearch] = useState("");
  const [unitFilter, setUnitFilter] = useState<string[]>([]);
  const [kindFilter, setKindFilter] = useState<CollageType[]>([]);
  const [hideEmpty, setHideEmpty] = useState(false);

  // Modals, drawer, inline editing
  const [importOpen, setImportOpen] = useState(false);
  const [blankOpen, setBlankOpen] = useState(false);
  const [blankName, setBlankName] = useState("");
  const [newBoardOpen, setNewBoardOpen] = useState(false);
  const [duplicatingBoard, setDuplicatingBoard] = useState<PreviewBoard | null>(null);
  const [openBoardId, setOpenBoardId] = useState<string | null>(null);
  const [addContext, setAddContext] = useState<AddContext | null>(null);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [renamingProject, setRenamingProject] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState("");

  const [busy, setBusy] = useState<"" | "refreshing" | "deleting" | "creating" | "editing">("");
  const [error, setError] = useState("");

  const activeIdRef = useRef<string | null>(null);

  // Photo autofill (app/lib/review-board-autofill.ts): one run at a time,
  // whichever project it is on. Stop only keeps further requests from starting.
  const [autofillRun, setAutofillRun] = useState<AutofillRun | null>(null);
  const [autofillBanner, setAutofillBanner] = useState<{ projectId: string; text: string } | null>(null);
  const [paidSearchConfirm, setPaidSearchConfirm] = useState<{ projectId: string; rows: number } | null>(null);
  const autofillRunRef = useRef<string | null>(null);
  const autofillStopRef = useRef(false);

  // Batch draft renders from the overview: one run at a time, whichever
  // project it is on. Its AbortController only tells runBoundedBatch to start
  // nothing more; no render request carries a signal.
  const [selectedBoardIds, setSelectedBoardIds] = useState<Set<string>>(() => new Set());
  const [batchVariant, setBatchVariant] = useState<string>(DEFAULT_BATCH_STYLE);
  const [batchQuality, setBatchQuality] = useState<string>(DEFAULT_BATCH_QUALITY);
  const [batchConfirm, setBatchConfirm] = useState<BatchConfirm | null>(null);
  const [batchRun, setBatchRun] = useState<BatchRun | null>(null);
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);
  const batchRunRef = useRef<string | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  // Boards with a render started from their drawer still in flight (drawerKey):
  // a batch leaves them out rather than send a second render for the board.
  const [drawerRenderingKeys, setDrawerRenderingKeys] = useState<ReadonlySet<string>>(() => new Set());
  // The same set for the batch worker, which runs across renders.
  const drawerRenderingRef = useRef<ReadonlySet<string>>(drawerRenderingKeys);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    drawerRenderingRef.current = drawerRenderingKeys;
  }, [drawerRenderingKeys]);

  const loadProjects = useCallback(async () => {
    const payload = await api<{ projects: Project[] }>("/api/autoboard/projects");
    setProjects(payload.projects);
    return payload.projects;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await loadProjects();
        if (!cancelled) {
          setActiveId((current) => {
            const resolved = current ?? list[0]?.id ?? null;
            activeIdRef.current = resolved;
            return resolved;
          });
        }
      } catch (cause) {
        if (!cancelled) setError((cause as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadProjects]);

  const selectProject = useCallback((nextId: string | null) => {
    if (activeIdRef.current !== nextId) {
      // A running batch or autofill is left alone: it belongs to the project it
      // started on, keeps going, and reports there. Only this project's
      // selection and any open confirmation are dropped.
      setSelectedBoardIds(new Set());
      setBatchConfirm(null);
      setPaidSearchConfirm(null);
    }
    activeIdRef.current = nextId;
    setActiveId(nextId);
    setOpenBoardId(null);
    setRenamingProject(false);
    setSearch("");
    setUnitFilter([]);
    setKindFilter([]);
    setHideEmpty(false);
  }, []);

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    void (async () => {
      try {
        const [payload, photoPayload, renderPayload] = await Promise.all([
          api<{ project: ProjectDetail; built: Built }>(`/api/autoboard/projects/${encodeURIComponent(activeId)}`),
          api<{ photos: ProjectPhoto[] }>(`/api/autoboard/projects/${encodeURIComponent(activeId)}/photos`),
          api<{ renders: BoardRender[] }>(`/api/autoboard/projects/${encodeURIComponent(activeId)}/renders`),
        ]);
        if (!cancelled && activeIdRef.current === activeId) {
          setDetail(payload.project);
          setBuilt(payload.built);
          setPhotos(photoPayload.photos);
          setRenders(renderPayload.renders);
        }
      } catch (cause) {
        if (!cancelled) setError((cause as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  // Derived rather than cleared in an effect: while a switch is in flight the
  // previous project's boards must not sit under the new project's name.
  const shown = detail && detail.id === activeId ? detail : null;

  const reloadProjectById = useCallback(async (targetId: string) => {
    const [payload, photoPayload, renderPayload] = await Promise.all([
      api<{ project: ProjectDetail; built: Built }>(`/api/autoboard/projects/${encodeURIComponent(targetId)}`),
      api<{ photos: ProjectPhoto[] }>(`/api/autoboard/projects/${encodeURIComponent(targetId)}/photos`),
      api<{ renders: BoardRender[] }>(`/api/autoboard/projects/${encodeURIComponent(targetId)}/renders`),
    ]);
    if (activeIdRef.current === targetId) {
      setDetail(payload.project);
      setBuilt(payload.built);
      setPhotos(photoPayload.photos);
      setRenders(renderPayload.renders);
    }
    return photoPayload.photos;
  }, []);

  const reloadActive = useCallback(async () => {
    if (!activeId) return;
    await reloadProjectById(activeId);
  }, [activeId, reloadProjectById]);

  // Fills slot photos for every placed row that has none: from the free
  // sources (the sheet's own photos, then each row's product link) — or, only
  // when `paid` comes from the explicit cost-stating control, also a web search
  // for the rows those leave empty. Never replaces a chosen photo: rows that
  // have one are not targeted, and the server's autoSelect fills only an
  // empty row.
  const runAutofill = useCallback(
    async (target: ProjectDetail, knownPhotos: ProjectPhoto[], paid: boolean) => {
      const projectId = target.id;
      if (autofillRunRef.current) {
        setAutofillBanner({
          projectId,
          text: "Photo autofill did not start: another autofill is still running. Start it here once that one is done.",
        });
        return;
      }
      const targets = autofillTargets(target.preview.boards, knownPhotos);
      if (!targets.length) {
        setAutofillBanner({ projectId, text: "Every placed row already has a photo chosen." });
        return;
      }
      autofillRunRef.current = projectId;
      autofillStopRef.current = false;
      setAutofillBanner(null);
      setAutofillRun({
        projectId,
        paid,
        stopping: false,
        progress: { phase: target.sheetId ? "sheet" : "links", checked: 0, total: targets.length, inFlight: 0 },
      });
      const photosEndpoint = `/api/autoboard/projects/${encodeURIComponent(projectId)}/photos`;
      let lastReload = 0;
      try {
        const summary = await runPhotoAutofill({
          targets,
          hasSheet: Boolean(target.sheetId),
          useWebSearch: paid,
          post: (body) =>
            api<Record<string, unknown>>(photosEndpoint, {
              method: "POST",
              headers: JSON_HEADERS,
              body: JSON.stringify(body),
            }),
          listSelectedRowIds: async () => {
            const latest = await reloadProjectById(projectId);
            return new Set(latest.filter((photo) => photo.status === "selected").map((photo) => photo.rowId));
          },
          isStopped: () => autofillStopRef.current,
          onProgress: (progress) => {
            setAutofillRun((current) => (current?.projectId === projectId ? { ...current, progress } : current));
            // Photos show up on the cards as they land, not only at the end.
            if (progress.checked - lastReload >= 4 && activeIdRef.current === projectId) {
              lastReload = progress.checked;
              void reloadProjectById(projectId).catch(() => {});
            }
          },
        });
        setAutofillBanner({ projectId, text: formatAutofillSummary(summary, { paid }) });
      } catch (cause) {
        setAutofillBanner({ projectId, text: `Photo autofill failed: ${(cause as Error).message}` });
      } finally {
        autofillRunRef.current = null;
        autofillStopRef.current = false;
        setAutofillRun(null);
        if (activeIdRef.current === projectId) await reloadProjectById(projectId).catch(() => {});
      }
    },
    [reloadProjectById],
  );

  const stopAutofill = useCallback(() => {
    autofillStopRef.current = true;
    setAutofillRun((current) => (current ? { ...current, stopping: true } : current));
  }, []);

  const createBlank = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      setBusy("creating");
      setError("");
      try {
        const payload = await api<{ project: ProjectDetail }>("/api/autoboard/projects", {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ name: blankName, blank: true }),
        });
        await loadProjects();
        selectProject(payload.project.id);
        setBlankName("");
        setBlankOpen(false);
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [blankName, loadProjects, selectProject],
  );

  const onImported = useCallback(
    async (project: ProjectDetail, options?: { autofillPhotos?: boolean }) => {
      await loadProjects();
      selectProject(project.id);
      setDetail(project);
      setPhotos([]);
      setRenders([]);
      setView("boards");
      if (options?.autofillPhotos) {
        // Free sources only: the import toggle never starts the paid search.
        void runAutofill(project, [], false);
      }
    },
    [loadProjects, selectProject, runAutofill],
  );

  const refresh = useCallback(async () => {
    if (!activeId) return;
    setBusy("refreshing");
    setError("");
    try {
      await api<{ project: ProjectDetail }>(`/api/autoboard/projects/${encodeURIComponent(activeId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ action: "refresh" }),
      });
      await reloadActive();
      await loadProjects();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy("");
    }
  }, [activeId, reloadActive, loadProjects]);

  const saveProjectName = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!activeId || !projectNameDraft.trim()) return;
      setBusy("editing");
      setError("");
      try {
        await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}`, {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ name: projectNameDraft.trim() }),
        });
        setRenamingProject(false);
        await reloadActive();
        await loadProjects();
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [activeId, projectNameDraft, reloadActive, loadProjects],
  );

  const createCustomBoard = useCallback(
    async (boardInput: {
      unitType: string;
      roomLabel: string;
      collageType: CollageType;
      title?: string;
      isolateScope?: boolean;
    }) => {
      if (!activeId) return;
      const payload = await api<{ project: ProjectDetail; boardId: string }>(
        `/api/autoboard/projects/${encodeURIComponent(activeId)}`,
        {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ action: "createBoard", board: boardInput }),
        },
      );
      await reloadActive();
      await loadProjects();
      setView("boards");
      setOpenBoardId(payload.boardId);
    },
    [activeId, reloadActive, loadProjects],
  );

  const duplicateBoard = useCallback(
    async (input: { boardId: string; roomSuffix?: string; title?: string }) => {
      if (!activeId) return;
      const payload = await api<{ project: ProjectDetail; boardId: string }>(
        `/api/autoboard/projects/${encodeURIComponent(activeId)}`,
        {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ action: "duplicateBoard", ...input }),
        },
      );
      await reloadActive();
      await loadProjects();
      setView("boards");
      setOpenBoardId(payload.boardId);
    },
    [activeId, reloadActive, loadProjects],
  );

  const swapSlot = useCallback(
    async (
      target: { unitType: string; roomLabel: string; collageType: string },
      slotId: string,
      rowId: string,
    ) => {
      if (!activeId) return;
      setBusy("editing");
      setError("");
      try {
        await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}`, {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            action: "swapSlot",
            unitType: target.unitType,
            roomLabel: target.roomLabel,
            collageType: target.collageType,
            slotId,
            rowId,
          }),
        });
        await reloadActive();
        await loadProjects();
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [activeId, reloadActive, loadProjects],
  );

  const pruneEmptyBoards = useCallback(async () => {
    if (!activeId) return;
    setBusy("editing");
    setError("");
    try {
      await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ action: "excludeEmptyBoards" }),
      });
      await reloadActive();
      await loadProjects();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy("");
    }
  }, [activeId, reloadActive, loadProjects]);

  const restoreAllBoards = useCallback(
    async (boardIds: string[]) => {
      if (!activeId || !boardIds.length) return;
      setBusy("editing");
      setError("");
      try {
        await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}`, {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ action: "restoreBoards", boardIds }),
        });
        await reloadActive();
        await loadProjects();
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [activeId, reloadActive, loadProjects],
  );

  const deleteActive = useCallback(async () => {
    if (!activeId) return;
    // Everything collected for the project goes with it, and none of it comes
    // back: say what, and let Cancel do nothing at all. The sheet itself is
    // never written by a delete (see autoboard-projects.ts deleteProject).
    const name = shown?.name ? `"${shown.name}"` : "this project";
    if (!window.confirm(`Delete ${name}? Its collected photos, board notes, renders and row edits are removed for good. The Smartsheet is not changed.`)) return;
    setBusy("deleting");
    setError("");
    try {
      await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}`, { method: "DELETE" });
      const list = await loadProjects();
      selectProject(list[0]?.id ?? null);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy("");
    }
  }, [activeId, loadProjects, selectProject, shown]);

  // One row's edits — pin, remove, restore, a field override, or a move (an
  // override of its unit type / room with a pin, committed together) — then
  // everything derived from the rows is fetched again: a pin moves a slot, and
  // a removal changes the built boards as well as the preview and the
  // project's row count.
  const patchRow = useCallback(
    async (rowId: string, patch: { excluded?: boolean; pin?: Pin | null; override?: RowOverride | null }) => {
      if (!activeId) return;
      setBusy("editing");
      setError("");
      try {
        await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}/rows/${encodeURIComponent(rowId)}`, {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify(patch),
        });
        await reloadActive();
        await loadProjects();
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [activeId, reloadActive, loadProjects],
  );

  const pinRow = useCallback((rowId: string, pin: Pin | null) => patchRow(rowId, { pin }), [patchRow]);
  const removeRow = useCallback((rowId: string) => patchRow(rowId, { excluded: true }), [patchRow]);
  const restoreRow = useCallback((rowId: string) => patchRow(rowId, { excluded: false }), [patchRow]);

  const moveRow = useCallback(
    async (rowId: string, target: MoveRowTarget) => {
      const existingOverride = shown?.edits.overrides[rowId] ?? {};
      await patchRow(rowId, {
        override: {
          ...existingOverride,
          unitType: target.unitType,
          roomType: target.roomType,
        },
        pin: target.pin,
      });
    },
    [shown, patchRow],
  );

  const assignRowToSlot = useCallback(
    async (rowId: string, board: PreviewBoard, slotId: string) => {
      if (!shown) return;
      const row = shown.rows.find((entry) => entry.rowId === rowId);
      const needsScopeMove =
        row &&
        (row.unitType.toLowerCase() !== board.unitType.toLowerCase() ||
          row.roomLabel.toLowerCase() !== board.roomLabel.toLowerCase());
      const existingOverride = shown.edits.overrides[rowId] ?? {};
      await patchRow(rowId, {
        override: needsScopeMove
          ? { ...existingOverride, unitType: board.unitType, roomType: board.roomLabel }
          : undefined,
        pin: { collageType: board.collageType, slotId },
      });
    },
    [shown, patchRow],
  );

  // A board's own removal — the whole board's card disappears from both
  // views, rows and all — as distinct from removing one of its rows; or its
  // title.
  const patchBoard = useCallback(
    async (boardId: string, patch: { excluded?: boolean; title?: string | null }) => {
      if (!activeId) return;
      setBusy("editing");
      setError("");
      try {
        await api(`/api/autoboard/projects/${encodeURIComponent(activeId)}/boards/${encodeURIComponent(boardId)}`, {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify(patch),
        });
        await reloadActive();
        await loadProjects();
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [activeId, reloadActive, loadProjects],
  );

  const removeBoard = useCallback(
    async (boardId: string) => {
      // The board this drawer shows is about to stop existing — close
      // before the removal lands rather than after, so the drawer never
      // sits open on a board no longer in the project.
      if (openBoardId === boardId) setOpenBoardId(null);
      await patchBoard(boardId, { excluded: true });
    },
    [openBoardId, patchBoard],
  );
  const restoreBoard = useCallback((boardId: string) => patchBoard(boardId, { excluded: false }), [patchBoard]);
  const renameBoard = useCallback(
    (boardId: string, title: string | null) => patchBoard(boardId, { title }),
    [patchBoard],
  );

  const onRowMutated = useCallback(async () => {
    await reloadActive();
    await loadProjects();
  }, [reloadActive, loadProjects]);

  const photosByRow = useMemo(() => {
    const map = new Map<string, ProjectPhoto[]>();
    for (const photo of photos) {
      const list = map.get(photo.rowId) ?? [];
      list.push(photo);
      map.set(photo.rowId, list);
    }
    return map;
  }, [photos]);

  const builtById = useMemo(() => {
    const map = new Map<string, BuiltBoard>();
    for (const board of built?.boards ?? []) map.set(board.id, board);
    return map;
  }, [built]);

  const rendersByBoard = useMemo(() => {
    const map = new Map<string, BoardRender[]>();
    for (const render of renders) {
      const list = map.get(render.boardId) ?? [];
      list.push(render);
      map.set(render.boardId, list);
    }
    return map;
  }, [renders]);

  const unitTypesInProject = useMemo(
    () => distinctSorted((shown?.preview.boards ?? []).map((board) => board.unitType)),
    [shown],
  );

  const kindCounts = useMemo(() => {
    const counts: Partial<Record<CollageType, number>> = {};
    for (const board of shown?.preview.boards ?? []) {
      counts[board.collageType] = (counts[board.collageType] ?? 0) + 1;
    }
    return counts;
  }, [shown]);

  const emptyBoardCount = useMemo(
    () => (shown?.preview.boards ?? []).filter((board) => board.slots.length === 0 && !board.custom).length,
    [shown],
  );

  const filteredBoards = useMemo(() => {
    const boards = shown?.preview.boards ?? [];
    const byUnit = unitFilter.length
      ? boards.filter((board) => unitFilter.some((u) => u.toLowerCase() === board.unitType.toLowerCase()))
      : boards;
    return filterProposedBoards(byUnit, {
      collageTypes: kindFilter,
      hideEmpty,
      search,
    });
  }, [shown, unitFilter, kindFilter, hideEmpty, search]);

  const tally = useMemo(() => {
    if (!shown) return null;
    return {
      slots: shown.preview.boards.reduce((sum, board) => sum + board.slots.length, 0),
      openSlots: shown.preview.boards.reduce((sum, board) => sum + board.unfilledSlots.length, 0),
      withPhoto: shown.preview.boards.reduce(
        (sum, board) =>
          sum +
          board.slots.filter((slot) => (photosByRow.get(slot.rowId) ?? []).some((p) => p.status === "selected")).length,
        0,
      ),
    };
  }, [shown, photosByRow]);

  // The rows Autofill would target, counted the way it counts them.
  const missingPhotoRowCount = useMemo(
    () => (shown ? autofillTargets(shown.preview.boards, photos).length : 0),
    [shown, photos],
  );

  const existingBoards = useMemo((): ExistingBoard[] => {
    if (!shown) return [];
    const removedIds = new Set(shown.edits.removedBoards.map((board) => board.id));
    const list: ExistingBoard[] = [
      ...shown.preview.boards.map((board) => ({ id: board.id, title: board.title, removed: false })),
      ...shown.edits.removedBoards.map((board) => ({ id: board.id, title: board.title, removed: true })),
    ];
    const known = new Set(list.map((board) => board.id));
    for (const [id, def] of Object.entries(shown.edits.customBoards ?? {})) {
      if (!known.has(id)) list.push({ id, title: def.title ?? id, removed: removedIds.has(id) });
    }
    return list;
  }, [shown]);
  const existingBoardIds = useMemo(() => existingBoards.map((board) => board.id), [existingBoards]);

  const unplacedCount = useMemo(() => {
    if (!shown) return 0;
    const { substitutes, unmapped, skippedRoomItems, conflicts } = shown.preview;
    return (
      shown.edits.removedBoards.length +
      shown.edits.removed.length +
      substitutes.length +
      conflicts.length +
      unmapped.length +
      skippedRoomItems.length
    );
  }, [shown]);

  const rowSuggestions = useMemo(
    () => ({
      unitTypes: distinctSorted([
        ...(shown?.rows ?? []).map((row) => row.unitType),
        ...(shown?.preview.boards ?? []).map((b) => b.unitType),
      ]),
      rooms: distinctSorted([
        ...(shown?.rows ?? []).map((row) => row.roomLabel || row.roomOriginal),
        ...(shown?.preview.boards ?? []).map((b) => b.roomLabel),
      ]),
      costCodes: distinctSorted((shown?.rows ?? []).map((row) => row.costCode)),
    }),
    [shown],
  );

  const overriddenRowIds = useMemo(() => new Set(Object.keys(shown?.edits.overrides ?? {})), [shown]);
  const manualRowIds = useMemo(() => new Set(shown?.edits.manualRowIds ?? []), [shown]);

  const openPreviewBoard = useMemo(
    () => shown?.preview.boards.find((board) => board.id === openBoardId) ?? null,
    [shown, openBoardId],
  );
  const editingRow = useMemo(
    () => shown?.rows.find((row) => row.rowId === editingRowId) ?? null,
    [shown, editingRowId],
  );

  const hasActiveFilters = Boolean(search.trim() || unitFilter.length || kindFilter.length || hideEmpty);

  const allReadyBoardIds = useMemo(() => (built?.boards ?? []).map((board) => board.id), [built]);

  const effectiveSelectedBoardIds = useMemo(
    () => reconcileSelectedBoardIds(selectedBoardIds, allReadyBoardIds),
    [selectedBoardIds, allReadyBoardIds],
  );

  const visibleReadyBoardIds = useMemo(
    () => filteredBoards.filter((board) => builtById.has(board.id)).map((board) => board.id),
    [filteredBoards, builtById],
  );

  const selectedVisibleReadyCount = useMemo(
    () => visibleReadyBoardIds.filter((id) => effectiveSelectedBoardIds.has(id)).length,
    [visibleReadyBoardIds, effectiveSelectedBoardIds],
  );

  const allVisibleReadySelected =
    visibleReadyBoardIds.length > 0 && selectedVisibleReadyCount === visibleReadyBoardIds.length;
  const totalSelectedReadyCount = effectiveSelectedBoardIds.size;
  const isBatchRunning = Boolean(shown && batchRun?.projectId === shown.id);
  // A batch running on another project: this one cannot start its own.
  const batchElsewhere = Boolean(batchRun && (!shown || batchRun.projectId !== shown.id));

  const drawerRenderingIds = useMemo(() => {
    const ids = new Set<string>();
    if (!shown) return ids;
    const prefix = drawerKey(shown.id, "");
    for (const key of drawerRenderingKeys) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }, [shown, drawerRenderingKeys]);

  // Per-card batch state: while running, queued and in flight; after it, the
  // boards that failed and the ones the stop kept from starting.
  const batchCardStates = useMemo(() => {
    const states = new Map<string, BatchCardState>();
    if (!shown) return states;
    if (batchResult?.projectId === shown.id) {
      for (const id of batchResult.notStarted) states.set(id, { state: "notStarted" });
      for (const [id, message] of Object.entries(batchResult.failed)) states.set(id, { state: "failed", error: message });
    }
    if (batchRun?.projectId === shown.id) {
      for (const id of batchRun.queued) states.set(id, { state: batchRun.stopping ? "notStarted" : "queued" });
      for (const id of batchRun.rendering) states.set(id, { state: "rendering" });
    }
    return states;
  }, [shown, batchRun, batchResult]);

  // The open board's stage buttons wait while the batch still has it queued
  // or in flight.
  const openBoardBatchLocked = Boolean(
    openBoardId &&
      batchRun &&
      shown &&
      batchRun.projectId === shown.id &&
      ((!batchRun.stopping && batchRun.queued.has(openBoardId)) || batchRun.rendering.has(openBoardId)),
  );

  const toggleReadyBoard = useCallback(
    (boardId: string) => {
      // The open confirm states a selection; a changed one needs a new confirm.
      setBatchConfirm(null);
      setSelectedBoardIds((current) => toggleBoardSelection(current, boardId, allReadyBoardIds));
    },
    [allReadyBoardIds],
  );

  const toggleSelectAllVisibleReady = useCallback(() => {
    setSelectedBoardIds((current) => {
      const reconciled = reconcileSelectedBoardIds(current, allReadyBoardIds);
      return allVisibleReadySelected
        ? deselectReadyBoardIds(reconciled, visibleReadyBoardIds)
        : selectReadyBoardIds(reconciled, visibleReadyBoardIds);
    });
  }, [allReadyBoardIds, allVisibleReadySelected, visibleReadyBoardIds]);

  const clearBatchSelection = useCallback(() => {
    setSelectedBoardIds(new Set());
  }, []);

  const markDrawerRender = useCallback((projectId: string, boardId: string, active: boolean) => {
    setDrawerRenderingKeys((current) => {
      const key = drawerKey(projectId, boardId);
      if (current.has(key) === active) return current;
      const next = new Set(current);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // Step one of a batch: say what will be sent and what it may cost. Nothing
  // renders until the confirm's own button is pressed.
  const openBatchConfirm = useCallback(() => {
    if (!shown || batchRunRef.current) return;
    const chosen = shown.preview.boards.filter(
      (board) => effectiveSelectedBoardIds.has(board.id) && builtById.has(board.id),
    );
    if (!chosen.length) return;
    const runnable = chosen.filter((board) => !drawerRenderingKeys.has(drawerKey(shown.id, board.id)));
    const titles: Record<string, string> = {};
    for (const board of runnable) titles[board.id] = board.title;
    const estimateUsd = runnable.length
      ? estimateBatchDraftCost(
          runnable.map((board) => ({
            collageType: board.collageType,
            referenceCount: builtById.get(board.id)?.referenceCount ?? 0,
          })),
          batchQuality,
        )
      : null;
    setBatchResult(null);
    setBatchConfirm({
      projectId: shown.id,
      boardIds: runnable.map((board) => board.id),
      titles,
      variant: batchVariant,
      quality: batchQuality,
      estimateUsd,
      skippedRendering: chosen.length - runnable.length,
    });
  }, [shown, effectiveSelectedBoardIds, builtById, drawerRenderingKeys, batchQuality, batchVariant]);

  const runBatch = useCallback(
    async (plan: BatchConfirm) => {
      if (batchRunRef.current || !plan.boardIds.length) return;
      batchRunRef.current = plan.projectId;
      const controller = new AbortController();
      batchAbortRef.current = controller;
      const { projectId, quality, variant, titles } = plan;
      const total = plan.boardIds.length;
      setBatchConfirm(null);
      setBatchResult(null);
      setBatchRun({
        projectId,
        projectName: shown?.name ?? "",
        total,
        queued: new Set(plan.boardIds),
        rendering: new Set(),
        done: 0,
        failed: 0,
        stopping: false,
        quality,
        variant,
      });
      const failedById: Record<string, string> = {};
      const update = (change: (run: BatchRun) => BatchRun) =>
        setBatchRun((current) => (current?.projectId === projectId ? change(current) : current));
      try {
        const result = await runBoundedBatch(
          plan.boardIds,
          BATCH_RENDER_CONCURRENCY,
          // The request gets no signal: Stop keeps the next board from
          // starting, and a render already sent finishes and is billed.
          async (boardId) => {
            if (drawerRenderingRef.current.has(drawerKey(projectId, boardId))) {
              throw new Error("not rendered — a render from its drawer is still running. Nothing was sent.");
            }
            // What the board's drawer has typed is saved before the render
            // reads it; if it cannot be, this board is not sent at all.
            try {
              await flushBoardSaves(projectId, boardId);
            } catch (cause) {
              const reason = cause instanceof BoardEditsNotSavedError ? cause.reason : (cause as Error).message;
              throw new Error(`not rendered — its edits could not be saved (${reason}). Nothing was sent.`);
            }
            const payload = await api<{ render: BoardRender }>(
              `/api/autoboard/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}/renders`,
              {
                method: "POST",
                headers: JSON_HEADERS,
                body: JSON.stringify({ kind: "draft", variant, quality }),
              },
            );
            return payload.render;
          },
          {
            signal: controller.signal,
            onItemStart: (boardId) =>
              update((run) => {
                const queued = new Set(run.queued);
                queued.delete(boardId);
                const rendering = new Set(run.rendering);
                rendering.add(boardId);
                return { ...run, queued, rendering };
              }),
            onItemDone: (boardId, _index, outcome) => {
              if (!outcome.ok) failedById[boardId] = outcome.error;
              update((run) => {
                const rendering = new Set(run.rendering);
                rendering.delete(boardId);
                return { ...run, rendering, done: run.done + 1, failed: run.failed + (outcome.ok ? 0 : 1) };
              });
              if (outcome.ok && activeIdRef.current === projectId) {
                const created = outcome.value;
                setRenders((current) => [created, ...current.filter((entry) => entry.id !== created.id)]);
              }
            },
          },
        );
        // Read back at the end: every landed render, and the record a failed
        // one leaves when it may have been billed, come from the server.
        if (activeIdRef.current === projectId) await reloadProjectById(projectId).catch(() => {});
        const firstFailure = result.failed[0];
        setBatchResult({
          projectId,
          text: formatBatchRenderSummary({
            succeededCount: result.succeeded.length,
            failedCount: result.failed.length,
            notStartedCount: result.notStarted.length,
            total,
            aborted: result.aborted,
            quality,
            variant,
            firstError: firstFailure
              ? `${titles[firstFailure.item] ?? firstFailure.item}: ${firstFailure.error}`
              : undefined,
          }),
          isError: result.failed.length > 0 && result.succeeded.length === 0,
          failed: failedById,
          notStarted: new Set(result.notStarted),
        });
      } finally {
        batchRunRef.current = null;
        batchAbortRef.current = null;
        setBatchRun(null);
      }
    },
    [shown, reloadProjectById],
  );

  const stopBatch = useCallback(() => {
    batchAbortRef.current?.abort();
    setBatchRun((current) => (current ? { ...current, stopping: true } : current));
  }, []);

  return (
    <div className={styles.page}>
      <RouteReady path="/review-boards" />
      <SiteNavigation active="review" />

      <div className={`${styles.shell} ${view === "boards" ? styles.shellWide : ""}`}>
        <aside className={styles.rail} aria-label="Stored projects">
          <div className={styles.railHead}>
            <h2 className={styles.railTitle}>Projects</h2>
            <span className={styles.count}>{projects.length}</span>
          </div>

          {projects.length === 0 ? (
            <p className={styles.empty}>
              No projects stored yet. Import a Smartsheet or CSV schedule, or start a blank project below.
            </p>
          ) : (
            <ul className={styles.projectList}>
              {projects.map((project) => (
                <li key={project.id}>
                  <button
                    type="button"
                    className={styles.projectButton}
                    aria-current={project.id === activeId}
                    onClick={() => selectProject(project.id)}
                  >
                    <span className={styles.projectName}>{project.name}</span>
                    <span className={styles.projectMeta}>
                      {project.boardCount} boards · {project.rowCount} rows · {formatDate(project.updatedAt)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          <section className={styles.railCreate} aria-label="Create a project">
            <button
              type="button"
              className={`${styles.primary} ${styles.fullWidth}`}
              disabled={busy !== ""}
              onClick={() => setImportOpen(true)}
            >
              + Import Smartsheet / CSV
            </button>

            {blankOpen ? (
              <form className={styles.blankInlineForm} onSubmit={(event) => void createBlank(event)}>
                <label className={styles.label} htmlFor="blank-name">
                  Blank project name
                </label>
                <input
                  id="blank-name"
                  className={styles.input}
                  value={blankName}
                  placeholder="Client sample kit"
                  autoFocus
                  onChange={(event) => setBlankName(event.target.value)}
                />
                <p className={styles.help}>
                  No sheet behind it. Add items one at a time with Add item; they are stored with the project.
                </p>
                <div className={styles.actions}>
                  <button type="submit" className={styles.primary} disabled={busy !== ""}>
                    {busy === "creating" ? "Creating…" : "Create"}
                  </button>
                  <button
                    type="button"
                    className={styles.secondary}
                    disabled={busy === "creating"}
                    onClick={() => {
                      setBlankOpen(false);
                      setBlankName("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <button
                type="button"
                className={`${styles.secondary} ${styles.fullWidth}`}
                disabled={busy !== ""}
                onClick={() => setBlankOpen(true)}
              >
                + New blank project
              </button>
            )}

            {error ? (
              <p className={styles.notice} role="alert">
                {error}
              </p>
            ) : null}
          </section>
        </aside>

        <main className={styles.main}>
          {shown ? (
            <>
              <div className={styles.mainHead}>
                <div className={styles.mainHeadLeft}>
                  {renamingProject ? (
                    <form className={styles.inlineRenameForm} onSubmit={(event) => void saveProjectName(event)}>
                      <input
                        className={styles.input}
                        value={projectNameDraft}
                        aria-label="Project name"
                        autoFocus
                        onChange={(event) => setProjectNameDraft(event.target.value)}
                      />
                      <button
                        type="submit"
                        className={styles.primary}
                        disabled={busy !== "" || !projectNameDraft.trim()}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        className={styles.secondary}
                        disabled={busy !== ""}
                        onClick={() => setRenamingProject(false)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <div className={styles.titleRow}>
                      <h1 className={styles.mainTitle}>{shown.name}</h1>
                      <button
                        type="button"
                        className={styles.photoAction}
                        disabled={busy !== ""}
                        onClick={() => {
                          setProjectNameDraft(shown.name);
                          setRenamingProject(true);
                        }}
                      >
                        Rename
                      </button>
                    </div>
                  )}
                  <p className={styles.source}>{shown.source}</p>
                </div>

                <div className={styles.actions}>
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={busy !== ""}
                    onClick={() =>
                      setAddContext({
                        unitType: shown.filter.unitTypes?.length === 1 ? shown.filter.unitTypes[0] : "",
                        room: shown.filter.rooms?.length === 1 ? shown.filter.rooms[0] : "",
                        pin: null,
                      })
                    }
                  >
                    + Add item
                  </button>
                  <button
                    type="button"
                    className={styles.secondary}
                    disabled={busy !== ""}
                    onClick={() => setNewBoardOpen(true)}
                  >
                    + New board
                  </button>
                  {autofillRun?.projectId === shown.id ? (
                    <button
                      type="button"
                      className={`${styles.secondary} ${styles.nowrapAction}`}
                      disabled={autofillRun.stopping}
                      onClick={stopAutofill}
                    >
                      {autofillRun.stopping ? "Stopping…" : "Stop autofill"}
                    </button>
                  ) : missingPhotoRowCount > 0 ? (
                    <>
                      <button
                        type="button"
                        className={`${styles.secondary} ${styles.nowrapAction}`}
                        disabled={busy !== "" || autofillRun !== null}
                        onClick={() => {
                          setPaidSearchConfirm(null);
                          void runAutofill(shown, photos, false);
                        }}
                        title="Fills empty slot photos from the sheet's own images, then each item's product link. Free: no web search is sent."
                      >
                        Autofill photos ({missingPhotoRowCount})
                      </button>
                      {/* The paid tier: its own control, and it only opens a
                          confirmation stating the most it can cost. */}
                      <button
                        type="button"
                        className={`${styles.secondary} ${styles.nowrapAction}`}
                        disabled={busy !== "" || autofillRun !== null || paidSearchConfirm?.projectId === shown.id}
                        onClick={() => setPaidSearchConfirm({ projectId: shown.id, rows: missingPhotoRowCount })}
                        title="Paid OpenAI web search for rows the sheet and product links leave without a photo. Shows the cost before anything is sent."
                      >
                        Search the web (paid, up to {missingPhotoRowCount})…
                      </button>
                    </>
                  ) : null}
                  {shown.sheetId ? (
                    <button
                      type="button"
                      className={styles.secondary}
                      onClick={() => void refresh()}
                      disabled={busy !== ""}
                    >
                      {busy === "refreshing" ? "Re-reading…" : "Re-read sheet"}
                    </button>
                  ) : null}
                  {emptyBoardCount > 0 ? (
                    <button
                      type="button"
                      className={styles.secondary}
                      onClick={() => void pruneEmptyBoards()}
                      disabled={busy !== ""}
                      title="Removes every automatic board with no filled slot; each can be restored from Removed boards"
                    >
                      Prune empty ({emptyBoardCount})
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={styles.quiet}
                    onClick={() => void deleteActive()}
                    disabled={busy !== "" || batchRun?.projectId === shown.id || autofillRun?.projectId === shown.id}
                    title={
                      batchRun?.projectId === shown.id || autofillRun?.projectId === shown.id
                        ? "Wait for this project's batch render or photo autofill to finish"
                        : undefined
                    }
                  >
                    {busy === "deleting" ? "Deleting…" : "Delete"}
                  </button>
                </div>
              </div>

              {paidSearchConfirm?.projectId === shown.id && !autofillRun ? (
                <div className={styles.confirmPanel} role="group" aria-labelledby="paid-search-title">
                  <p id="paid-search-title" className={styles.confirmPanelTitle}>
                    Search the web for missing photos?
                  </p>
                  <p className={styles.help}>
                    {paidSearchPlan(paidSearchConfirm.rows).text} The sheet&rsquo;s images and each product link are
                    tried first, free. A photo found is chosen only for a slot that has none; no chosen photo is
                    replaced.
                  </p>
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.primary}
                      disabled={busy !== ""}
                      autoFocus
                      onClick={() => {
                        // More rows lack a photo than the figure stated: ask
                        // again with the real number rather than exceed it.
                        if (missingPhotoRowCount > paidSearchConfirm.rows) {
                          setPaidSearchConfirm({ projectId: shown.id, rows: missingPhotoRowCount });
                          return;
                        }
                        setPaidSearchConfirm(null);
                        void runAutofill(shown, photos, true);
                      }}
                    >
                      Search up to {paidSearchConfirm.rows} row{paidSearchConfirm.rows === 1 ? "" : "s"}
                    </button>
                    <button type="button" className={styles.secondary} onClick={() => setPaidSearchConfirm(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {autofillRun?.projectId === shown.id ? (
                <div className={styles.autofillStrip} role="status" aria-live="polite">
                  <span className={styles.autofillStripText}>{autofillStatusText(autofillRun)}</span>
                </div>
              ) : autofillBanner?.projectId === shown.id ? (
                <div className={styles.autofillStrip} role="status" aria-live="polite">
                  <span className={styles.autofillStripText}>{autofillBanner.text}</span>
                  <button type="button" className={styles.inlineLink} onClick={() => setAutofillBanner(null)}>
                    Dismiss
                  </button>
                </div>
              ) : null}

              {tally ? (
                <div className={styles.tally}>
                  <div className={styles.tallyItem}>
                    <span className={styles.tallyValue}>{shown.preview.boards.length}</span>
                    <span className={styles.tallyLabel}>Boards</span>
                  </div>
                  <div className={styles.tallyItem}>
                    <span className={styles.tallyValue}>{built?.boards.length ?? 0}</span>
                    <span className={styles.tallyLabel}>Ready to render</span>
                  </div>
                  <div className={styles.tallyItem}>
                    <span className={styles.tallyValue}>{tally.slots}</span>
                    <span className={styles.tallyLabel}>Slots filled</span>
                  </div>
                  <div className={styles.tallyItem}>
                    <span className={styles.tallyValue}>{tally.withPhoto}</span>
                    <span className={styles.tallyLabel}>Photos chosen</span>
                  </div>
                  {renders.some(hasRenderImage) ? (
                    <div className={styles.tallyItem}>
                      <span className={styles.tallyValue}>{renders.filter(hasRenderImage).length}</span>
                      <span className={styles.tallyLabel}>Renders</span>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className={styles.views} role="tablist" aria-label="Workspace view">
                <button
                  type="button"
                  role="tab"
                  className={styles.viewTab}
                  aria-selected={view === "boards"}
                  onClick={() => setView("boards")}
                >
                  Boards ({shown.preview.boards.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  className={styles.viewTab}
                  aria-selected={view === "slots"}
                  onClick={() => setView("slots")}
                >
                  All slots ({tally?.slots ?? 0})
                </button>
                <button
                  type="button"
                  role="tab"
                  className={styles.viewTab}
                  aria-selected={view === "unplaced"}
                  onClick={() => setView("unplaced")}
                >
                  Unplaced &amp; hidden ({unplacedCount})
                </button>
              </div>

              {view !== "unplaced" && shown.preview.boards.length > 0 ? (
                <div className={styles.filterBar} role="search" aria-label="Filter boards">
                  <input
                    className={`${styles.input} ${styles.filterSearch}`}
                    value={search}
                    placeholder="Filter by room, title, item, or SKU…"
                    aria-label="Filter boards by room, title, item, or SKU"
                    onChange={(event) => setSearch(event.target.value)}
                  />
                  <div className={styles.filterChips}>
                    {unitTypesInProject.length > 1
                      ? unitTypesInProject.map((unit) => (
                          <button
                            key={unit}
                            type="button"
                            className={styles.chip}
                            aria-pressed={unitFilter.includes(unit)}
                            onClick={() => setUnitFilter((current) => toggleValue(current, unit))}
                          >
                            {unit}
                          </button>
                        ))
                      : null}
                    {BOARD_KINDS.map((kind) => {
                      const count = kindCounts[kind] ?? 0;
                      if (!count) return null;
                      return (
                        <button
                          key={kind}
                          type="button"
                          className={styles.chip}
                          aria-pressed={kindFilter.includes(kind)}
                          onClick={() => setKindFilter((current) => toggleValue(current, kind))}
                        >
                          {BOARD_KIND_LABELS[kind].replace(/ Collage| Palette/g, "")}
                          <span className={styles.chipCount}>{count}</span>
                        </button>
                      );
                    })}
                    {emptyBoardCount > 0 ? (
                      <button
                        type="button"
                        className={styles.chip}
                        aria-pressed={hideEmpty}
                        onClick={() => setHideEmpty((current) => !current)}
                      >
                        Hide empty
                        <span className={styles.chipCount}>{emptyBoardCount}</span>
                      </button>
                    ) : null}
                    {hasActiveFilters ? (
                      <button
                        type="button"
                        className={styles.inlineLink}
                        onClick={() => {
                          setSearch("");
                          setUnitFilter([]);
                          setKindFilter([]);
                          setHideEmpty(false);
                        }}
                      >
                        Clear filters
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {view === "boards" ? (
                <>
                  {allReadyBoardIds.length > 0 ? (
                    <div className={styles.batchPanel}>
                      <section className={styles.batchRenderBar} aria-label="Batch render ready boards">
                        <div className={styles.batchSelectionGroup}>
                          <button
                            type="button"
                            className={styles.chip}
                            aria-pressed={allVisibleReadySelected}
                            disabled={isBatchRunning || visibleReadyBoardIds.length === 0}
                            onClick={() => {
                              setBatchConfirm(null);
                              toggleSelectAllVisibleReady();
                            }}
                          >
                            {allVisibleReadySelected
                              ? `Deselect all (${visibleReadyBoardIds.length})`
                              : `Select all ready (${visibleReadyBoardIds.length})`}
                          </button>
                          {totalSelectedReadyCount > 0 && !isBatchRunning ? (
                            <button
                              type="button"
                              className={styles.inlineLink}
                              onClick={() => {
                                setBatchConfirm(null);
                                clearBatchSelection();
                              }}
                            >
                              Clear
                            </button>
                          ) : null}
                          <span className={styles.batchSelectionCount}>
                            {totalSelectedReadyCount} of {allReadyBoardIds.length} ready selected
                          </span>
                        </div>

                        <div className={styles.batchRenderControls}>
                          <label className={styles.batchSelectField}>
                            <span className={styles.batchSelectLabel}>Style</span>
                            <select
                              className={`${styles.select} ${styles.batchSelect}`}
                              aria-label="Batch render style"
                              value={batchVariant}
                              disabled={isBatchRunning}
                              onChange={(event) => {
                                setBatchConfirm(null);
                                setBatchVariant(event.target.value);
                              }}
                            >
                              {BATCH_STYLE_OPTIONS.map((option) => (
                                <option key={option.key} value={option.key}>
                                  {option.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className={styles.batchSelectField}>
                            <span className={styles.batchSelectLabel}>Quality</span>
                            <select
                              className={`${styles.select} ${styles.batchSelect}`}
                              aria-label="Batch render quality"
                              value={batchQuality}
                              disabled={isBatchRunning}
                              onChange={(event) => {
                                setBatchConfirm(null);
                                setBatchQuality(event.target.value);
                              }}
                            >
                              {BATCH_QUALITY_OPTIONS.map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          {isBatchRunning && batchRun ? (
                            <button
                              type="button"
                              className={`${styles.secondary} ${styles.nowrapAction} ${styles.batchActionButton}`}
                              disabled={batchRun.stopping}
                              onClick={stopBatch}
                            >
                              {batchRun.stopping ? "Stopping…" : "Stop"}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`${styles.primary} ${styles.nowrapAction} ${styles.batchActionButton}`}
                              disabled={
                                busy !== "" ||
                                totalSelectedReadyCount === 0 ||
                                batchElsewhere ||
                                batchConfirm?.projectId === shown.id
                              }
                              onClick={openBatchConfirm}
                            >
                              {totalSelectedReadyCount > 0
                                ? `Render selected (${totalSelectedReadyCount})…`
                                : "Render selected"}
                            </button>
                          )}
                        </div>
                      </section>

                      {batchConfirm?.projectId === shown.id && !isBatchRunning ? (
                        <div className={styles.confirmPanel} role="group" aria-labelledby="batch-confirm-title">
                          <p id="batch-confirm-title" className={styles.confirmPanelTitle}>
                            Render {batchConfirm.boardIds.length} draft{batchConfirm.boardIds.length === 1 ? "" : "s"}:{" "}
                            {styleLabelFor(batchConfirm.variant)} · {qualityLabelFor(batchConfirm.quality)}
                          </p>
                          <p className={styles.help}>
                            {batchConfirm.boardIds.length === 0
                              ? "Nothing to send: every selected board has a render from its drawer still running."
                              : batchConfirm.estimateUsd !== null
                                ? `${batchConfirm.boardIds.length} paid render${batchConfirm.boardIds.length === 1 ? "" : "s"}, one per board, estimated ${formatUsd(batchConfirm.estimateUsd)} in total.`
                                : `${batchConfirm.boardIds.length} paid render${batchConfirm.boardIds.length === 1 ? "" : "s"}, one per board, at ${qualityLabelFor(batchConfirm.quality)}; there is no cost estimate for this quality.`}
                            {batchConfirm.skippedRendering
                              ? ` ${batchConfirm.skippedRendering} selected board${batchConfirm.skippedRendering === 1 ? " is" : "s are"} left out: a render from ${batchConfirm.skippedRendering === 1 ? "its" : "their"} drawer is still running.`
                              : ""}{" "}
                            The quality is saved to each board, as choosing it in the board&rsquo;s drawer does (Low
                            clears a saved choice back to the stage defaults). Up to {BATCH_RENDER_CONCURRENCY} run at
                            once; Stop starts no more, and lets the ones already sent finish.
                          </p>
                          <div className={styles.actions}>
                            <button
                              type="button"
                              className={styles.primary}
                              disabled={batchConfirm.boardIds.length === 0 || batchElsewhere}
                              autoFocus
                              onClick={() => {
                                // A drawer render started on one of these boards
                                // since the confirm opened: state the new count
                                // rather than send a second render for it.
                                if (batchConfirm.boardIds.some((id) => drawerRenderingIds.has(id))) {
                                  openBatchConfirm();
                                  return;
                                }
                                void runBatch(batchConfirm);
                              }}
                            >
                              Render {batchConfirm.boardIds.length} draft{batchConfirm.boardIds.length === 1 ? "" : "s"}
                            </button>
                            <button type="button" className={styles.secondary} onClick={() => setBatchConfirm(null)}>
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {isBatchRunning && batchRun ? (
                        <div className={styles.autofillStrip} role="status" aria-live="polite">
                          <span className={styles.autofillStripText}>
                            {batchRun.stopping
                              ? `Stopping — ${batchRun.rendering.size} still finishing (already sent, so they may be billed); ${batchRun.queued.size} will not start.`
                              : `Rendering ${batchRun.rendering.size} at once · ${batchRun.done} of ${batchRun.total} done${
                                  batchRun.failed ? ` · ${batchRun.failed} failed` : ""
                                } · ${styleLabelFor(batchRun.variant)} · ${qualityLabelFor(batchRun.quality)}`}
                          </span>
                        </div>
                      ) : batchResult?.projectId === shown.id ? (
                        <div
                          className={`${styles.autofillStrip} ${batchResult.isError ? styles.batchBannerError : ""}`}
                          role="status"
                          aria-live="polite"
                        >
                          <span className={styles.autofillStripText}>{batchResult.text}</span>
                          <button type="button" className={styles.inlineLink} onClick={() => setBatchResult(null)}>
                            Dismiss
                          </button>
                        </div>
                      ) : batchElsewhere && batchRun ? (
                        <div className={styles.autofillStrip} role="status">
                          <span className={styles.autofillStripText}>
                            A batch render is running on {batchRun.projectName || "another project"}; another can start
                            once it is done.
                          </span>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <BoardsGrid
                    boards={filteredBoards}
                    totalBoards={shown.preview.boards.length}
                    builtById={builtById}
                    photosByRow={photosByRow}
                    rendersByBoard={rendersByBoard}
                    selectedBoardIds={effectiveSelectedBoardIds}
                    batchStates={batchCardStates}
                    drawerRenderingIds={drawerRenderingIds}
                    batchRunning={isBatchRunning}
                    busy={busy !== ""}
                    onToggleSelectBoard={toggleReadyBoard}
                    onOpenBoard={setOpenBoardId}
                    onDuplicateBoard={setDuplicatingBoard}
                    onRemoveBoard={removeBoard}
                    onAddFirstItem={() => setAddContext({ unitType: "", room: "", pin: null })}
                    onNewBoard={() => setNewBoardOpen(true)}
                  />
                </>
              ) : view === "slots" ? (
                filteredBoards.length === 0 ? (
                  <p className={styles.placeholder}>
                    {shown.preview.boards.length === 0
                      ? "No boards in this project yet. Click + New board or + Add item to begin."
                      : "No boards match your current filters."}
                  </p>
                ) : (
                  <div className={styles.boards}>
                    {filteredBoards.map((board) => (
                      <article key={board.id} className={styles.board}>
                        <header className={styles.boardHead}>
                          <div className={styles.boardHeadRow}>
                            <span className={styles.boardRoom}>
                              {board.unitType} · {board.roomLabel}
                            </span>
                            <div className={styles.boardHeadTools}>
                              <button
                                type="button"
                                className={styles.photoAction}
                                onClick={() => setOpenBoardId(board.id)}
                              >
                                Edit board
                              </button>
                              <button
                                type="button"
                                className={styles.photoAction}
                                disabled={busy !== ""}
                                onClick={() => setDuplicatingBoard(board)}
                              >
                                Duplicate
                              </button>
                              <button
                                type="button"
                                className={styles.photoAction}
                                disabled={busy !== ""}
                                onClick={() => void removeBoard(board.id)}
                                title="Removes this board from the project; its rows stay. Restore it from Removed boards."
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                          <span className={styles.boardKind}>{board.title}</span>
                          <span className={styles.boardFill}>
                            {board.slots.length} of {board.slots.length + board.unfilledSlots.length} slots
                          </span>
                        </header>

                        <ul className={styles.slots}>
                          {board.slots.map((slot) => {
                            const rowPhotos = photosByRow.get(slot.rowId) ?? [];
                            const chosen = rowPhotos.some((photo) => photo.status === "selected");
                            return (
                              <li key={slot.slotId} className={styles.slot}>
                                <span
                                  className={`${styles.dot} ${chosen ? styles.dotFilled : styles.dotNeedsPhoto}`}
                                  aria-hidden="true"
                                />
                                <span className={styles.slotBody}>
                                  <span className={styles.slotName}>
                                    <span className={styles.visuallyHidden}>Filled: </span>
                                    {slot.brand ? <strong>{slot.brand}</strong> : null}
                                    {slot.brand ? " " : ""}
                                    {withoutBrandPrefix(slot.name, slot.brand)}
                                    {slot.tier ? <span className={styles.tier}>{slot.tier}</span> : null}
                                  </span>
                                  <span className={styles.slotMeta}>
                                    <span className={styles.visuallyHidden}>
                                      {chosen ? "photo chosen. " : "no photo yet. "}
                                    </span>
                                    {slot.slotId}
                                    {slot.sku ? ` · ${slot.sku}` : ""}
                                    {slot.qty > 1 ? ` · qty ${slot.qty}` : ""}
                                    {slot.pinned ? <span className={styles.pinTag}>· pinned</span> : null}
                                    {overriddenRowIds.has(slot.rowId) ? (
                                      <span className={styles.pinTag}>· edited</span>
                                    ) : null}
                                    {manualRowIds.has(slot.rowId) ? (
                                      <span className={styles.pinTag}>· added</span>
                                    ) : null}
                                  </span>
                                  <RowTools
                                    rowId={slot.rowId}
                                    roomLabel={board.roomLabel}
                                    currentBoardId={board.id}
                                    pin={shown.edits.pins[slot.rowId]}
                                    boards={shown.preview.boards}
                                    busy={busy !== ""}
                                    onPin={pinRow}
                                    onMove={moveRow}
                                    onEdit={setEditingRowId}
                                    onRemove={removeRow}
                                  />
                                  {slot.candidates && slot.candidates.length > 0 ? (
                                    <SlotCandidatesSwap
                                      candidates={slot.candidates}
                                      busy={busy !== ""}
                                      onSwap={(rowId) => swapSlot(board, slot.slotId, rowId)}
                                    />
                                  ) : null}
                                  <SlotPhotos
                                    projectId={shown.id}
                                    rowId={slot.rowId}
                                    itemName={slot.name}
                                    brand={slot.brand}
                                    sku={slot.sku}
                                    role={slot.role}
                                    reference={slot.reference}
                                    photos={rowPhotos}
                                    onChanged={reloadActive}
                                  />
                                </span>
                              </li>
                            );
                          })}

                          {board.unfilledSlots.map((slot) => (
                            <li key={slot.slotId} className={styles.slot}>
                              <span
                                className={`${styles.dot} ${slot.required ? styles.dotRequired : styles.dotOptional}`}
                                aria-hidden="true"
                              />
                              <span className={styles.slotBody}>
                                <div className={styles.unfilledInlineRow}>
                                  <div>
                                    <span className={`${styles.slotName} ${styles.slotNameEmpty}`}>{slot.role}</span>
                                    <span className={styles.slotMeta}>
                                      {slot.slotId} · {slot.required ? "required" : "optional"}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    className={styles.photoAction}
                                    disabled={busy !== ""}
                                    onClick={() =>
                                      setAddContext({
                                        unitType: board.unitType,
                                        room: board.roomLabel,
                                        pin: { collageType: board.collageType, slotId: slot.slotId, role: slot.role },
                                      })
                                    }
                                  >
                                    + Fill
                                  </button>
                                </div>
                                {slot.candidates && slot.candidates.length > 0 ? (
                                  <SlotCandidatesSwap
                                    candidates={slot.candidates}
                                    busy={busy !== ""}
                                    onSwap={(rowId) => swapSlot(board, slot.slotId, rowId)}
                                  />
                                ) : null}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </article>
                    ))}
                  </div>
                )
              ) : (
                <GapsSection
                  preview={shown.preview}
                  edits={shown.edits}
                  busy={busy !== ""}
                  onPin={pinRow}
                  onMove={moveRow}
                  onSwapSlot={swapSlot}
                  onEdit={setEditingRowId}
                  onRemove={removeRow}
                  onRestore={restoreRow}
                  onRestoreBoard={restoreBoard}
                  onRestoreAllBoards={restoreAllBoards}
                />
              )}

              <BoardDrawer
                projectId={shown.id}
                previewBoard={openPreviewBoard}
                builtBoard={openPreviewBoard ? builtById.get(openPreviewBoard.id) ?? null : null}
                allBoards={shown.preview.boards}
                customTitle={openPreviewBoard ? shown.edits.boardTitles[openPreviewBoard.id] : undefined}
                renders={openPreviewBoard ? rendersByBoard.get(openPreviewBoard.id) ?? [] : []}
                photosByRow={photosByRow}
                projectRows={shown.rows}
                pins={shown.edits.pins}
                overriddenRowIds={overriddenRowIds}
                manualRowIds={manualRowIds}
                hasSheet={Boolean(shown.sheetId)}
                busy={busy !== ""}
                batchLocked={openBoardBatchLocked}
                onClose={() => setOpenBoardId(null)}
                onSaved={reloadActive}
                onRenderActivity={(boardId, active) => markDrawerRender(shown.id, boardId, active)}
                onRenameBoard={renameBoard}
                onDuplicateBoard={(board) => setDuplicatingBoard(board)}
                onPinRow={pinRow}
                onMoveRow={moveRow}
                onSwapSlot={swapSlot}
                onAssignRowToSlot={assignRowToSlot}
                onRemoveRow={removeRow}
                onEditRow={setEditingRowId}
                onAddSlotItem={(board, slot) =>
                  setAddContext({
                    unitType: board.unitType,
                    room: board.roomLabel,
                    pin: { collageType: board.collageType, slotId: slot.slotId, role: slot.role },
                  })
                }
                onRemoveBoard={removeBoard}
              />

              <NewBoardDialog
                open={newBoardOpen}
                unitSuggestions={rowSuggestions.unitTypes}
                roomSuggestions={rowSuggestions.rooms}
                defaultUnitType={shown.filter.unitTypes?.length === 1 ? shown.filter.unitTypes[0] : ""}
                existingBoards={existingBoards}
                onClose={() => setNewBoardOpen(false)}
                onCreate={createCustomBoard}
              />

              <DuplicateBoardDialog
                board={duplicatingBoard}
                existingBoardIds={existingBoardIds}
                onClose={() => setDuplicatingBoard(null)}
                onDuplicate={duplicateBoard}
              />

              <AddRowDialog
                projectId={shown.id}
                open={Boolean(addContext)}
                hasSheet={Boolean(shown.sheetId)}
                onlyUnitType={addContext?.unitType ?? ""}
                onlyRoom={addContext?.room ?? ""}
                prefillPin={addContext?.pin ?? null}
                onClose={() => setAddContext(null)}
                onAdded={onRowMutated}
              />

              <EditRowDialog
                projectId={shown.id}
                row={editingRow}
                hasOverride={Boolean(editingRow && overriddenRowIds.has(editingRow.rowId))}
                suggestions={rowSuggestions}
                onClose={() => setEditingRowId(null)}
                onSaved={onRowMutated}
              />
            </>
          ) : (
            <section className={styles.emptyStage} aria-label="Review boards overview">
              <p className={styles.emptyStageKicker}>Review boards</p>
              <h1 className={styles.emptyStageTitle}>
                {projects.length === 0
                  ? "Assemble and edit material review boards in one place."
                  : "Select a project from the rail."}
              </h1>
              <p className={styles.emptyStageBody}>
                {projects.length === 0
                  ? "Import from Smartsheet or upload a CSV schedule to map columns and stage 2+ slot boards, or start a blank project to curate Kitchen, Bath, and Lighting boards."
                  : "Switch between stored projects on the left to edit board compositions, manage reference photos, and render review boards."}
              </p>
              {projects.length === 0 ? (
                <div className={styles.actions}>
                  <button type="button" className={styles.primary} onClick={() => setImportOpen(true)}>
                    + Import Smartsheet / CSV
                  </button>
                  <button type="button" className={styles.secondary} onClick={() => setBlankOpen(true)}>
                    + New blank project
                  </button>
                </div>
              ) : null}
            </section>
          )}
        </main>
      </div>

      <SmartsheetImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onCreated={onImported}
      />
    </div>
  );
}

/**
 * Every board in the project as one grid — rendered, ready to render, waiting
 * for photos, or empty — so what is missing is as visible as what is done.
 *
 * Utilitarian on purpose: a card shows the board's best render (final >
 * confirm > draft; only a render that has an image) or else its chosen
 * reference photos in a fixed 4:3 frame, so a wall of boards stays scannable
 * by sight. A render still in progress, or one that failed, is stated in
 * words and never pictured. Everything else (settings, items, the stages and
 * their renders) lives behind the card, in the drawer that opens beside it.
 */
function BoardsGrid({
  boards,
  totalBoards,
  builtById,
  photosByRow,
  rendersByBoard,
  selectedBoardIds,
  batchStates,
  drawerRenderingIds,
  batchRunning,
  busy,
  onToggleSelectBoard,
  onOpenBoard,
  onDuplicateBoard,
  onRemoveBoard,
  onAddFirstItem,
  onNewBoard,
}: {
  boards: PreviewBoard[];
  totalBoards: number;
  builtById: Map<string, BuiltBoard>;
  photosByRow: Map<string, ProjectPhoto[]>;
  rendersByBoard: Map<string, BoardRender[]>;
  selectedBoardIds: ReadonlySet<string>;
  batchStates: ReadonlyMap<string, BatchCardState>;
  drawerRenderingIds: ReadonlySet<string>;
  batchRunning: boolean;
  busy: boolean;
  onToggleSelectBoard: (boardId: string) => void;
  onOpenBoard: (boardId: string) => void;
  onDuplicateBoard: (board: PreviewBoard) => void;
  onRemoveBoard: (boardId: string) => Promise<void>;
  onAddFirstItem: () => void;
  onNewBoard: () => void;
}) {
  // Card photos on screen when the grid first appears dissolve on load;
  // the rest print in with scroll (effects.css, mc-print-later).
  const gridRef = useRef<HTMLDivElement>(null);
  const printLater = usePrintInLater(
    gridRef,
    boards.map((board) => `${board.id}:${board.slots.length}`).join("|"),
  );

  if (totalBoards === 0) {
    return (
      <section className={styles.emptyStage} aria-label="Empty project">
        <p className={styles.emptyStageKicker}>No boards yet</p>
        <h2 className={styles.emptyStageTitle}>Create a room board or add your first item.</h2>
        <p className={styles.emptyStageBody}>
          Start a Kitchen, Bath, or Lighting board directly, or add items and let them group into room boards
          automatically. Every board opens in the studio drawer for slot curation, photo discovery, and rendering.
        </p>
        <div className={styles.actions}>
          <button type="button" className={styles.primary} onClick={onNewBoard}>
            + New board
          </button>
          <button type="button" className={styles.secondary} onClick={onAddFirstItem}>
            + Add first item
          </button>
        </div>
      </section>
    );
  }

  if (boards.length === 0) {
    return <p className={styles.placeholder}>No boards match your active filters.</p>;
  }

  return (
    <div ref={gridRef} className={styles.unifiedBoardGrid}>
      {boards.map((board) => {
        const builtBoard = builtById.get(board.id) ?? null;
        const isReady = Boolean(builtBoard);
        const isSelected = isReady && selectedBoardIds.has(board.id);
        const batchState = batchStates.get(board.id) ?? null;
        const boardRenders = rendersByBoard.get(board.id) ?? [];
        const pendingRenders = boardRenders.filter((render) => renderDisplayState(render) === "pending").length;
        const failedRenders = boardRenders.filter((render) => renderDisplayState(render) === "failed").length;
        const imageRenders = boardRenders.length - pendingRenders - failedRenders;
        // In progress: sent by the batch, by the board's drawer, or recorded
        // pending on the server (another tab, or a render still landing).
        const isRendering =
          batchState?.state === "rendering" || drawerRenderingIds.has(board.id) || pendingRenders > 0;
        // Only a render with an image can be the card's picture.
        const featuredRender = pickFeaturedRender(boardRenders);
        const featuredStale = featuredRender ? isRenderStale(builtBoard, featuredRender) : false;

        const selectedPhotos: string[] = [];
        for (const slot of board.slots) {
          const picked = (photosByRow.get(slot.rowId) ?? []).find((photo) => photo.status === "selected");
          if (picked) selectedPhotos.push(picked.imageUrl);
        }
        const images = selectedPhotos.slice(0, 6);
        const totalSlots = board.slots.length + board.unfilledSlots.length;
        const minNeeded = board.custom ? 1 : 2;
        const statusLabel = isRendering
          ? "Rendering…"
          : batchState?.state === "queued"
            ? "Queued"
            : batchState?.state === "failed"
              ? "Batch render failed"
              : batchState?.state === "notStarted"
                ? "Not started"
                : featuredRender
                  ? `${featuredRender.kind} ${featuredRender.variant}${featuredStale ? " · stale" : ""}`
                  : builtBoard
                    ? "Ready"
                    : board.slots.length === 0
                      ? "Empty"
                      : `${selectedPhotos.length}/${minNeeded} photos`;

        return (
          <article
            key={board.id}
            className={styles.unifiedCard}
            data-selected={isSelected || undefined}
            data-rendering={isRendering || undefined}
            data-batch-state={batchState?.state}
          >
            <div className={styles.unifiedCardTop}>
              {isReady ? (
                <label className={styles.cardSelectLabel}>
                  <input
                    type="checkbox"
                    className={styles.cardSelectCheckbox}
                    checked={isSelected}
                    disabled={batchRunning}
                    aria-label={`Select ${board.title} for batch render`}
                    onChange={() => onToggleSelectBoard(board.id)}
                  />
                  <span className={styles.unifiedStatus}>
                    <span
                      className={`${styles.dot} ${styles.dotInline} ${styles.dotFilled}`}
                      aria-hidden="true"
                    />
                    <span>{statusLabel}</span>
                  </span>
                </label>
              ) : (
                <span className={styles.unifiedStatus}>
                  <span
                    className={`${styles.dot} ${styles.dotInline} ${
                      board.slots.length > 0 ? styles.dotNeedsPhoto : styles.dotOptional
                    }`}
                    aria-hidden="true"
                  />
                  <span>{statusLabel}</span>
                </span>
              )}
              <span className={styles.cardTopActions}>
                <button
                  type="button"
                  className={styles.cardHideButton}
                  disabled={busy || batchRunning}
                  onClick={() => onDuplicateBoard(board)}
                  title="Copies this board as an alternate scheme of its room, kept with the project"
                >
                  Duplicate
                </button>
                <button
                  type="button"
                  className={styles.cardHideButton}
                  disabled={busy || batchRunning}
                  onClick={() => void onRemoveBoard(board.id)}
                  title="Removes this board from the project; its rows stay. Restore it from Removed boards."
                >
                  Remove
                </button>
              </span>
            </div>

            <button
              type="button"
              className={styles.unifiedCardBody}
              onClick={() => onOpenBoard(board.id)}
            >
              <span className={styles.cardPreviewWrap}>
                {featuredRender ? (
                  <span className={styles.cardRenderedPreview}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- see SlotPhotos */}
                    <img
                      className={`mc-print-in ${printInClass(printLater, `render-${featuredRender.id}`)}`}
                      data-print-id={`render-${featuredRender.id}`}
                      src={featuredRender.imageUrl}
                      alt={`${board.title} ${featuredRender.kind} ${featuredRender.variant}`}
                      loading="lazy"
                    />
                  </span>
                ) : images.length > 0 ? (
                  <span className={styles.cardMosaicFrame}>
                    <span className={styles.builtBoardMosaic} data-count={Math.min(images.length, 6) || 1}>
                      {images.map((src, index) => (
                        // eslint-disable-next-line @next/next/no-img-element -- see SlotPhotos
                        <img
                          key={`${board.id}-${index}`}
                          className={`mc-print-in ${printInClass(printLater, `${board.id}-${index}`)}`}
                          data-print-id={`${board.id}-${index}`}
                          src={src}
                          alt=""
                          loading="lazy"
                        />
                      ))}
                    </span>
                  </span>
                ) : board.slots.length > 0 ? (
                  <span className={styles.cardTextPreview}>
                    <span className={styles.cardPreviewItems}>
                      {board.slots.slice(0, 4).map((slot) => (
                        <span key={slot.slotId} className={styles.cardPreviewLine}>
                          <span className={styles.cardPreviewSlot}>{slot.slotId}</span>
                          <span>{slot.name}</span>
                        </span>
                      ))}
                      {board.slots.length > 4 ? (
                        <span className={styles.cardPreviewMore}>+{board.slots.length - 4} more items</span>
                      ) : null}
                    </span>
                  </span>
                ) : (
                  <span className={styles.cardEmptyPreview}>0 slots filled · open to assign items, or remove</span>
                )}

                {isRendering ? (
                  <span className={styles.cardRenderingOverlay} aria-live="polite">
                    <span className={styles.cardRenderingBar} aria-hidden="true" />
                    <span className={styles.cardRenderingTag}>Rendering…</span>
                  </span>
                ) : null}
              </span>

              <span className={styles.unifiedCardFoot}>
                <span className={styles.boardRoom}>
                  {board.unitType} · {board.roomLabel}
                  {board.custom ? " · custom" : ""}
                </span>
                <span className={styles.unifiedCardTitle}>{board.title}</span>
                <span className={styles.unifiedCardMeta}>
                  {board.slots.length}
                  {totalSlots ? `/${totalSlots}` : ""} slots · {selectedPhotos.length} photo
                  {selectedPhotos.length === 1 ? "" : "s"}
                  {imageRenders ? ` · ${imageRenders} render${imageRenders === 1 ? "" : "s"}` : ""}
                </span>
                {failedRenders ? (
                  <span className={styles.cardStateNote}>
                    {failedRenders} failed render{failedRenders === 1 ? "" : "s"} — may have been billed; open the
                    board to delete
                  </span>
                ) : null}
                {batchState?.state === "failed" && batchState.error ? (
                  <span className={styles.cardStateNote}>{batchState.error}</span>
                ) : null}
              </span>
            </button>
          </article>
        );
      })}
    </div>
  );
}

/**
 * Everything the rules could not place, stated rather than hidden. This mirrors
 * the CLI's gaps.md: a board that looks complete while rows quietly went
 * missing is the failure mode the whole pipeline is built to avoid.
 *
 * From here a held-back substitute or a conflict's alternate goes onto its
 * slot in one click, any row can be moved onto a board, edited, pinned or
 * removed, and removed rows and boards are restored.
 */
function GapsSection({
  preview,
  edits,
  busy,
  onPin,
  onMove,
  onSwapSlot,
  onEdit,
  onRemove,
  onRestore,
  onRestoreBoard,
  onRestoreAllBoards,
}: {
  preview: BoardsPreview;
  edits: ProjectEdits;
  busy: boolean;
  onPin: (rowId: string, pin: Pin | null) => Promise<void>;
  onMove: (rowId: string, target: MoveRowTarget) => Promise<void>;
  onSwapSlot: (
    target: { unitType: string; roomLabel: string; collageType: string },
    slotId: string,
    rowId: string,
  ) => Promise<void>;
  onEdit: (rowId: string) => void;
  onRemove: (rowId: string) => Promise<void>;
  onRestore: (rowId: string) => Promise<void>;
  onRestoreBoard: (boardId: string) => Promise<void>;
  onRestoreAllBoards: (boardIds: string[]) => Promise<void>;
}) {
  const { substitutes, unmapped, skippedRooms, skippedRoomItems, conflicts } = preview;
  const removed = edits.removed;
  const removedBoards = edits.removedBoards;

  if (
    !substitutes.length &&
    !unmapped.length &&
    !skippedRooms.length &&
    !skippedRoomItems.length &&
    !conflicts.length &&
    !removed.length &&
    !removedBoards.length
  ) {
    return (
      <p className={styles.placeholder}>
        Everything in this project is placed — no removed boards or rows, unmapped rows, or conflicts.
      </p>
    );
  }

  return (
    <section className={styles.gaps} aria-label="Rows the rules could not place, and removed boards">
      <h2 className={styles.gapsTitle}>Not placed</h2>
      <p className={styles.gapsIntro}>
        Every row the rules could not put on a board, and why. Nothing here is an error on its own — a
        substitute is held back deliberately, and an unmapped row may simply not belong on a presentation
        board. Use one on its slot, Move it onto a board, or Pin it to put it on a slot anyway; Remove takes it off
        every board until restored.
      </p>

      {removedBoards.length ? (
        <div className={styles.gapGroup}>
          <div className={styles.gapGroupHeadRow}>
            <h3 className={styles.gapHead}>Removed boards ({removedBoards.length})</h3>
            {removedBoards.length > 1 ? (
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy}
                onClick={() => void onRestoreAllBoards(removedBoards.map((entry) => entry.id))}
              >
                Restore all ({removedBoards.length})
              </button>
            ) : null}
          </div>
          <ul className={styles.gapList}>
            {removedBoards.map((entry) => (
              <li key={entry.id} className={styles.gapItem}>
                {entry.title}{" "}
                <span className={styles.gapWhere}>
                  {entry.unitType} {entry.roomLabel} · {entry.kindLabel}
                </span>
                <span className={styles.gapTools}>
                  <button
                    type="button"
                    className={styles.photoAction}
                    disabled={busy}
                    onClick={() => void onRestoreBoard(entry.id)}
                  >
                    Restore
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {removed.length ? (
        <div className={styles.gapGroup}>
          <h3 className={styles.gapHead}>Removed from every board ({removed.length})</h3>
          <ul className={styles.gapList}>
            {removed.map((entry) => (
              <li key={entry.rowId} className={styles.gapItem}>
                {entry.itemName}{" "}
                <span className={styles.gapWhere}>
                  {entry.unitType} {entry.roomLabel}
                  {entry.sku ? ` · ${entry.sku}` : ""}
                </span>
                <span className={styles.gapTools}>
                  <button
                    type="button"
                    className={styles.photoAction}
                    disabled={busy}
                    onClick={() => void onRestore(entry.rowId)}
                  >
                    Restore
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {substitutes.length ? (
        <div className={styles.gapGroup}>
          <h3 className={styles.gapHead}>Substitutes held back from a slot ({substitutes.length})</h3>
          <ul className={styles.gapList}>
            {substitutes.map((entry) => (
              <li key={`${entry.rowId}-${entry.collageType}-${entry.slotId}`} className={styles.gapItem}>
                <div>
                  {entry.itemName}{" "}
                  <span className={styles.gapWhere}>
                    {entry.unitType} · {entry.roomLabel} · {entry.slotId}
                  </span>
                </div>
                <div className={styles.gapActionsCluster}>
                  <button
                    type="button"
                    className={styles.photoAction}
                    disabled={busy}
                    onClick={() =>
                      void onSwapSlot(
                        {
                          unitType: entry.unitType,
                          roomLabel: entry.roomLabel,
                          collageType: entry.collageType,
                        },
                        entry.slotId,
                        entry.rowId,
                      )
                    }
                  >
                    Use on {entry.slotId}
                  </button>
                  <RowTools
                    rowId={entry.rowId}
                    roomLabel={entry.roomLabel}
                    pin={edits.pins[entry.rowId]}
                    boards={preview.boards}
                    busy={busy}
                    onPin={onPin}
                    onMove={onMove}
                    onEdit={onEdit}
                    onRemove={onRemove}
                  />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {conflicts.length ? (
        <div className={styles.gapGroup}>
          <h3 className={styles.gapHead}>Slots more than one row matched ({conflicts.length})</h3>
          <ul className={styles.gapList}>
            {conflicts.map((entry) => (
              <li
                key={`${entry.unitType}-${entry.roomLabel}-${entry.collageType}-${entry.slotId}`}
                className={styles.gapItem}
              >
                <div>
                  <strong>{entry.picked.itemName}</strong> won{" "}
                  <span className={styles.gapWhere}>
                    {entry.unitType} · {entry.roomLabel} · {entry.slotId}
                  </span>
                </div>
                <div className={styles.gapActionsCluster}>
                  {entry.alternates.map((alternate) => (
                    <button
                      key={alternate.rowId}
                      type="button"
                      className={styles.photoAction}
                      disabled={busy}
                      onClick={() =>
                        void onSwapSlot(
                          {
                            unitType: entry.unitType,
                            roomLabel: entry.roomLabel,
                            collageType: entry.collageType,
                          },
                          entry.slotId,
                          alternate.rowId,
                        )
                      }
                    >
                      Use {alternate.itemName}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {unmapped.length ? (
        <div className={styles.gapGroup}>
          <h3 className={styles.gapHead}>Rows that matched no slot ({unmapped.length})</h3>
          <ul className={styles.gapList}>
            {unmapped.map((entry) => (
              <li key={entry.rowId} className={styles.gapItem}>
                {entry.itemName}{" "}
                <span className={styles.gapWhere}>
                  {entry.unitType} {entry.roomLabel}
                  {entry.costCode ? ` · ${entry.costCode}` : ""}
                </span>
                <RowTools
                  rowId={entry.rowId}
                  roomLabel={entry.roomLabel}
                  pin={edits.pins[entry.rowId]}
                  boards={preview.boards}
                  busy={busy}
                  onPin={onPin}
                  onMove={onMove}
                  onEdit={onEdit}
                  onRemove={onRemove}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {skippedRooms.length ? (
        <div className={styles.gapGroup}>
          <h3 className={styles.gapHead}>Rooms no board type maps to ({skippedRooms.length})</h3>
          <ul className={styles.gapList}>
            {skippedRooms.map((entry) => (
              <li key={`${entry.unitType}-${entry.roomLabel}`} className={styles.gapItem}>
                {entry.roomLabel}{" "}
                <span className={styles.gapWhere}>
                  {entry.unitType} · {entry.itemCount} rows
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {skippedRoomItems.length ? (
        <div className={styles.gapGroup}>
          <h3 className={styles.gapHead}>Rows in those rooms, individually ({skippedRoomItems.length})</h3>
          <p className={styles.help}>
            None of these rooms has a board of its own, so nothing here is a slot the rules missed — but a light
            fixture in a living room, dining room, or foyer belongs on the unit&rsquo;s lighting board. Pin one
            there, Move an item onto a Kitchen, Bath or Lighting board, or remove it if it genuinely has no board.
          </p>
          <ul className={styles.gapList}>
            {skippedRoomItems.map((entry) => (
              <li key={entry.rowId} className={styles.gapItem}>
                {entry.itemName}{" "}
                <span className={styles.gapWhere}>
                  {entry.unitType} {entry.roomLabel}
                  {entry.costCode ? ` · ${entry.costCode}` : ""}
                </span>
                <RowTools
                  rowId={entry.rowId}
                  roomLabel={entry.roomLabel}
                  pin={edits.pins[entry.rowId]}
                  boards={preview.boards}
                  busy={busy}
                  onPin={onPin}
                  onMove={onMove}
                  onEdit={onEdit}
                  onRemove={onRemove}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
