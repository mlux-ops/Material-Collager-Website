// Automatic reference photos for a review-board project's rows, in tiers.
//
// 1. The project's own Smartsheet: photos embedded in or attached to its rows.
//    Free. The route syncs a bounded slice per call and answers with the rows
//    it has not reached yet (`remainingRowIds`); those go back until none are
//    left — or until a call fails to shrink them, so a route that stops making
//    progress cannot loop this forever.
// 2. Each row's own reference link (the image, or the product page's
//    OpenGraph / JSON-LD images). Free.
// 3. A web search for the item name and SKU. PAID — one OpenAI request per row
//    that tiers 1 and 2 left without a photo. Sent only when `useWebSearch` is
//    exactly true, which only the explicit, cost-stating control does; the
//    import toggle and the "Autofill photos" button never set it.
//
// A stop prevents any further request from STARTING; a request already sent
// is allowed to finish and is counted as it finished (a web search already
// sent may be billed whatever happens next). Requests carry no abort signal
// for the same reason. The server never replaces a selected photo and never
// selects a rejected one (`autoSelect` only fills a row that has none), and
// rows that already have a selected photo are not targeted at all.
//
// Framework-free: the caller supplies `post`, so node --test can drive the
// whole flow without a network.

export type AutofillTarget = { rowId: string; role: string };

type SlotLike = { rowId: string; role: string };
type PhotoLike = { rowId: string; status: string };

/**
 * One target per distinct row that fills a slot on any of `boards` and has no
 * selected photo yet, in board order. A row on several boards is fetched once.
 */
export function autofillTargets(
  boards: readonly { slots: readonly SlotLike[] }[],
  photos: readonly PhotoLike[],
): AutofillTarget[] {
  const selected = new Set(photos.filter((photo) => photo.status === "selected").map((photo) => photo.rowId));
  const seen = new Set<string>();
  const targets: AutofillTarget[] = [];
  for (const board of boards) {
    for (const slot of board.slots) {
      if (!slot.rowId || seen.has(slot.rowId) || selected.has(slot.rowId)) continue;
      seen.add(slot.rowId);
      targets.push({ rowId: slot.rowId, role: slot.role });
    }
  }
  return targets;
}

/**
 * The cost of the paid tier stated in plain words before it runs: one search
 * at most per row still without a photo, and only for rows the free tiers
 * leave empty — so "up to".
 */
export function paidSearchPlan(rowsWithoutPhoto: number): { maxSearches: number; text: string } {
  const rows = Math.max(0, Math.floor(rowsWithoutPhoto));
  const rowWord = rows === 1 ? "row" : "rows";
  const searchWord = rows === 1 ? "search" : "searches";
  return {
    maxSearches: rows,
    text:
      rows === 0
        ? "Every row on a board already has a photo; no web search is needed."
        : `${rows} ${rowWord} without a photo = up to ${rows} paid web ${searchWord} (OpenAI), one per row the sheet and product links cannot fill.`,
  };
}

export type AutofillPhase = "sheet" | "links" | "web";

export type AutofillProgress = {
  phase: AutofillPhase;
  checked: number;
  total: number;
  /** Requests sent and not yet answered. */
  inFlight: number;
};

export type AutofillSummary = {
  total: number;
  /** Rows that were answered (or found already filled). */
  checked: number;
  /** Rows that ended up with a photo selected or new candidates to choose from. */
  resolved: number;
  /** Rows filled by the sheet sync, before any link was read. */
  fromSheet: number;
  /** Paid web searches the server reports it actually sent. */
  webSearchIssued: number;
  /** Distinct reasons a reference link gave nothing, first few. */
  referenceErrors: string[];
  /** Distinct reasons a web search gave nothing, first few. */
  webSearchErrors: string[];
  /** Requests that failed outright (network, HTTP error), first few. */
  requestErrors: string[];
  /** A stop arrived before every row was reached. */
  stopped: boolean;
  /** Rows never reached because of the stop. */
  notStarted: number;
};

export type AutofillPost = (body: Record<string, unknown>) => Promise<Record<string, unknown>>;

const ERROR_SAMPLE = 3;

function addDistinct(list: string[], value: unknown) {
  if (typeof value !== "string" || !value.trim()) return;
  if (list.length >= ERROR_SAMPLE || list.includes(value)) return;
  list.push(value);
}

function errorText(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : String(cause);
}

/**
 * Runs the tiers for `targets`. `post` sends one JSON body to the project's
 * photos route and resolves with the parsed answer (rejecting on an error
 * answer). `listSelectedRowIds` re-reads which rows now have a selected
 * photo after the sheet sync; when it fails, every target goes on to tier 2,
 * where the server answers "already selected" for the ones the sync filled.
 */
export async function runPhotoAutofill(options: {
  targets: readonly AutofillTarget[];
  hasSheet: boolean;
  useWebSearch: boolean;
  post: AutofillPost;
  listSelectedRowIds?: () => Promise<Set<string>>;
  isStopped: () => boolean;
  onProgress?: (progress: AutofillProgress) => void;
  concurrency?: number;
}): Promise<AutofillSummary> {
  const { targets, hasSheet, post, listSelectedRowIds, isStopped, onProgress } = options;
  const useWebSearch = options.useWebSearch === true;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 3));
  const summary: AutofillSummary = {
    total: targets.length,
    checked: 0,
    resolved: 0,
    fromSheet: 0,
    webSearchIssued: 0,
    referenceErrors: [],
    webSearchErrors: [],
    requestErrors: [],
    stopped: false,
    notStarted: 0,
  };
  if (!targets.length) return summary;
  let inFlight = 0;
  const report = (phase: AutofillPhase) =>
    onProgress?.({ phase, checked: summary.checked, total: summary.total, inFlight });

  // Tier 1: the sheet's own photos, driven by what the route says is left.
  if (hasSheet) {
    report("sheet");
    let rowIds: string[] = targets.map((target) => target.rowId);
    while (rowIds.length && !isStopped()) {
      inFlight += 1;
      report("sheet");
      let remaining: string[] | null = null;
      try {
        const answer = await post({ action: "sync-smartsheet", rowIds, autoSelect: true });
        remaining = Array.isArray(answer.remainingRowIds)
          ? answer.remainingRowIds.filter((value): value is string => typeof value === "string")
          : [];
      } catch (cause) {
        addDistinct(summary.requestErrors, `Sheet photos: ${errorText(cause)}`);
      } finally {
        inFlight -= 1;
      }
      // A failed call, or one that did not shrink what is left, ends the
      // sync; the links tier still covers every row it did not fill.
      if (remaining === null || remaining.length >= rowIds.length) break;
      rowIds = remaining;
    }
  }

  let selectedNow = new Set<string>();
  if (hasSheet && listSelectedRowIds && !isStopped()) {
    try {
      selectedNow = await listSelectedRowIds();
    } catch {
      selectedNow = new Set();
    }
  }
  const pending: AutofillTarget[] = [];
  for (const target of targets) {
    if (selectedNow.has(target.rowId)) {
      summary.checked += 1;
      summary.resolved += 1;
      summary.fromSheet += 1;
    } else {
      pending.push(target);
    }
  }

  // Tiers 2 and 3: one request per row; the server reads the link first and
  // searches only when the link gave nothing and useWebSearch is true.
  const phase: AutofillPhase = useWebSearch ? "web" : "links";
  report(phase);
  let cursor = 0;
  const lane = async () => {
    while (cursor < pending.length && !isStopped()) {
      const target = pending[cursor];
      cursor += 1;
      inFlight += 1;
      report(phase);
      try {
        const answer = await post({
          action: "autofill-row",
          rowId: target.rowId,
          ...(target.role ? { role: target.role } : {}),
          autoSelect: true,
          useWebSearch,
        });
        if (answer.webSearchIssued === true) summary.webSearchIssued += 1;
        addDistinct(summary.referenceErrors, answer.referenceError);
        addDistinct(summary.webSearchErrors, answer.webSearchError);
        const status = answer.status;
        if (
          status === "already_selected" ||
          status === "selected_existing" ||
          status === "autofilled" ||
          status === "candidates_added"
        ) {
          summary.resolved += 1;
        }
      } catch (cause) {
        addDistinct(summary.requestErrors, errorText(cause));
      } finally {
        inFlight -= 1;
        summary.checked += 1;
        report(phase);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, lane));

  summary.notStarted = pending.length - cursor;
  summary.stopped = summary.notStarted > 0 || (isStopped() && summary.checked < summary.total);
  return summary;
}

/** The banner sentence after a run, with any reasons it gave for coming up empty. */
export function formatAutofillSummary(summary: AutofillSummary, options: { paid: boolean }): string {
  const rows = (count: number) => `${count} row${count === 1 ? "" : "s"}`;
  const parts: string[] = [];
  if (summary.stopped) {
    parts.push(
      `Photo autofill stopped: ${summary.checked} of ${rows(summary.total)} checked, ${summary.resolved} got a photo, ${summary.notStarted} not started.`,
    );
  } else if (summary.resolved > 0) {
    parts.push(`Photo autofill: ${summary.resolved} of ${rows(summary.total)} got a photo.`);
  } else {
    parts.push(`Photo autofill checked ${rows(summary.total)} and found no photo for any of them.`);
  }
  if (summary.fromSheet > 0) parts.push(`${summary.fromSheet} from the sheet.`);
  if (options.paid || summary.webSearchIssued > 0) {
    parts.push(
      `${summary.webSearchIssued} paid web search${summary.webSearchIssued === 1 ? "" : "es"} sent.`,
    );
  } else if (summary.resolved < summary.checked) {
    parts.push("No web search was sent.");
  }
  if (summary.referenceErrors.length) parts.push(`Reference links: ${summary.referenceErrors.join("; ")}.`);
  if (summary.webSearchErrors.length) parts.push(`Web search: ${summary.webSearchErrors.join("; ")}.`);
  if (summary.requestErrors.length) parts.push(`Errors: ${summary.requestErrors.join("; ")}.`);
  return parts.join(" ");
}
