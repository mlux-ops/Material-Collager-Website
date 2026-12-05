// Storage for the web review board's projects.
//
// A project is one Smartsheet, narrowed to the subsection a person picked, with
// the rows as they read at build time and the slot preview those rows produce.
// The rows are stored rather than re-fetched on every view: a board is a record
// of what the sheet said when it was built, and a live sheet changes under you.
// `refreshProject` is the explicit way to take a new reading.
//
// Tables are created lazily, matching generation-jobs.ts, so a fresh deployment
// needs no separate migration step.

import { env } from "cloudflare:workers";
import { buildGenerationPrompt } from "./collage.ts";
import {
  LIGHTING_SCOPE_LABEL,
  LIGHTING_TIERS,
  buildBoards,
  customScopeKey,
  lightingScopeLabel,
  lightingSlotId,
  slugify,
} from "./autoboard/match.ts";
import { DEFAULT_VARIANTS, boardPayload, type Variant } from "./autoboard/variants.ts";
import {
  SUNBURST_QUALITY_OPTIONS,
  boardForRender,
  renderOptionsHash,
  resolveRenderOptions,
  selectionHash,
} from "./autoboard/render-options.ts";
import {
  deleteProjectBoardState,
  emptyBoardState,
  listBoardState,
  saveBoardState,
  type BoardState,
} from "./autoboard-board-state.ts";
import {
  deleteProjectRenders,
  renderBoardDraft,
  type BoardRender,
  type RenderDeps,
  type RenderKind,
} from "./autoboard-renders.ts";
import { previewBoards, filterRows, type BoardsPreview, type SubsectionFilter } from "./autoboard/preview.ts";
import {
  applyBoardTitles,
  applyRowEdits,
  emptyRowEdits,
  excludeBoards,
  manualRow,
  swapSlotWinnerPins,
  validateCustomBoard,
  validatePin,
  validateRowOverride,
  type RemovedBoardSnapshot,
  type RowEdits,
  type RowOverride,
} from "./autoboard/row-edits.ts";
import { addSheetRow, fetchSheet, listSheets, sheetSchema, type RowField, type SheetSummary } from "./autoboard/sheet-write.ts";
import {
  collectRows,
  emptyGaps,
  inspectCsv,
  inspectSmartsheet,
  normalizeRoomLabel,
  validateColumnMap,
  type ColumnMap,
  type TabularInspection,
} from "./autoboard/source.ts";
import type { Board, CollageType, CustomBoardDef, Gaps, LibraryRow, SlotPin } from "./autoboard/types.ts";
import {
  cloneRowPhotos,
  deleteProjectPhotos,
  selectedImagesByRow,
  syncSmartsheetPhotosForProject,
  type SmartsheetPhotoSyncResult,
} from "./autoboard-photos.ts";
import {
  addManualRow,
  cloneBoardEditsBatch,
  deleteProjectRowEdits,
  listAllRowEdits,
  listRowEdits,
  moveRowBatch,
  putCustomBoard,
  restoreBoardsBatch,
  setBoardExcluded,
  setBoardsExcludedBatch,
  setBoardTitle,
  setRowExcluded,
  setRowOverride,
  setRowPin,
  swapSlotPinBatch,
} from "./autoboard-row-edits.ts";

// The subsection a project was built from, plus the column mapping a person
// confirmed for a sheet or CSV whose headers were not recognised on their own.
// A refresh reads the sheet through the same mapping.
export type StoredProjectFilter = SubsectionFilter & {
  columnMap?: ColumnMap;
};

export type AutoboardProject = {
  id: string;
  name: string;
  sheetId: string;
  source: string;
  filter: StoredProjectFilter;
  rowCount: number;
  boardCount: number;
  createdAt: number;
  updatedAt: number;
};

// The reviewer's edits as the UI sees them: what was removed (as it was when
// removed, so it can be shown and restored after a refresh), which rows are
// pinned where, which rows were added by hand, and the per-row field
// overrides, board titles and declared boards a person made.
export type ProjectEdits = {
  removed: LibraryRow[];
  removedBoards: RemovedBoardSnapshot[];
  pins: Record<string, SlotPin>;
  manualRowIds: string[];
  overrides: Record<string, RowOverride>;
  boardTitles: Record<string, string>;
  customBoards: Record<string, CustomBoardDef>;
};

export type AutoboardProjectDetail = AutoboardProject & {
  /** The rows the boards are built from: the stored reading plus the edits. */
  rows: LibraryRow[];
  preview: BoardsPreview;
  edits: ProjectEdits;
};

type ProjectRow = {
  id: string;
  name: string;
  sheet_id: string;
  source: string;
  filter_json: string;
  rows_json: string;
  preview_json: string;
  created_at: number;
  updated_at: number;
};

type RuntimeEnv = {
  DB?: D1Database;
  // In production this is a Secrets Store binding (wrangler.jsonc
  // `secrets_store_secrets`), which arrives as an object with an async get(),
  // not a string. It is a plain string when set as a Worker secret or in
  // .dev.vars. The reader takes either shape.
  SMARTSHEET_ACCESS_TOKEN?: string | SecretsStoreSecret;
};

function runtime(): RuntimeEnv {
  return env as unknown as RuntimeEnv;
}

// A D1 TEXT value is capped at 1 MB and a whole row at 2 MB. A filtered
// subsection is a few dozen rows, but an unfiltered sheet of several thousand
// would silently blow past it, so the write refuses early with a message that
// says what to do instead.
const MAX_STORED_JSON_BYTES = 800_000;

// What createProjectFromRows accepts in one call, before any row is read. A
// tracked project definition is a few hundred rows; this is the upper bound
// on what one request may ask the Worker to normalise.
const MAX_IMPORTED_ROWS = 5_000;

let schemaReady: Promise<D1Database> | null = null;

export function ensureProjectStorage(): Promise<D1Database> {
  schemaReady ??= initProjectStorage().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

async function initProjectStorage(): Promise<D1Database> {
  const { DB } = runtime();
  if (!DB) throw new Error("The review board is not configured on this deployment (no D1 binding `DB`).");
  await DB.prepare(`CREATE TABLE IF NOT EXISTS autoboard_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sheet_id TEXT NOT NULL,
    source TEXT NOT NULL,
    filter_json TEXT NOT NULL,
    rows_json TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`).run();
  await DB.prepare(
    "CREATE INDEX IF NOT EXISTS autoboard_projects_updated ON autoboard_projects (updated_at DESC)",
  ).run();
  return DB;
}

// Reads the token from whichever place holds it: the Secrets Store binding
// (production), a plain string binding (a Worker secret, or .dev.vars in local
// dev), or process.env, which nodejs_compat fills from string bindings and is
// the path OPENAI_API_KEY already uses. When none has it, the error says which
// step failed and lists the bindings the Worker DOES see — a secret that is in
// the wrong store, under a misspelt name, or without the Workers scope each
// shows up as a specific message rather than a bare "not set".
export async function smartsheetToken(): Promise<string> {
  const bound = runtime().SMARTSHEET_ACCESS_TOKEN;
  let storeProblem = "";
  if (bound && typeof bound === "object") {
    try {
      const value = (await bound.get()).trim();
      if (value) return value;
      storeProblem = "the Secrets Store entry is empty";
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      storeProblem = `the Secrets Store binding could not be read (${detail})`;
    }
  }
  const plain = (typeof bound === "string" ? bound.trim() : "") || process.env.SMARTSHEET_ACCESS_TOKEN?.trim();
  if (plain) return plain;
  if (storeProblem) {
    throw new Error(
      `SMARTSHEET_ACCESS_TOKEN is bound to the Secrets Store, but ${storeProblem}. In the Cloudflare dashboard ` +
        "(Storage & databases → Secrets Store) check that a secret named SMARTSHEET_ACCESS_TOKEN exists in the " +
        "store wrangler.jsonc names, with the Workers scope. For local dev, create a local copy: " +
        "`npx wrangler secrets-store secret create <store-id> --name SMARTSHEET_ACCESS_TOKEN --scopes workers`, " +
        "or put it in .dev.vars.",
    );
  }
  const visible = Object.keys(runtime()).sort();
  throw new Error(
    "SMARTSHEET_ACCESS_TOKEN is not set on this Worker" +
      (visible.length ? ` (it sees: ${visible.join(", ")})` : " (it sees no bindings at all)") +
      ". wrangler.jsonc should bind it from the Secrets Store (`secrets_store_secrets`); failing that, add it as a " +
      "Worker secret with `npx wrangler secret put SMARTSHEET_ACCESS_TOKEN`. For local dev, put it in .dev.vars.",
  );
}

export function projectId(): string {
  return `proj-${crypto.randomUUID()}`;
}

type UnplacedEntry = BoardsPreview["unmapped"][number];

/**
 * Rows a removed board leaves on no board at all.
 *
 * Removing a board keeps its rows: they still count toward any other board
 * they belong to (excludeBoards). A row in an ISOLATED declared scope (an
 * alternate scheme, CustomBoardDef.isolateScope) belongs to no automatic board,
 * so once the scheme's board is removed it would sit on no board and in no
 * gap list, silently. Those rows are reported as not placed instead, so a
 * person can see them, pin them elsewhere or remove them. Rows of a removed
 * automatic board keep the behaviour they always had.
 */
function rowsLeftByRemovedIsolatedBoards(
  rows: LibraryRow[],
  boards: { id: string; slots: { rowId: string }[] }[],
  excludedBoardIds: Set<string>,
  customBoards: CustomBoardDef[],
  alreadyListed: Set<string>,
): UnplacedEntry[] {
  const isolated = new Set(
    customBoards.filter((entry) => entry.isolateScope).map((entry) => customScopeKey(entry.unitType, entry.roomLabel)),
  );
  if (!isolated.size || !excludedBoardIds.size) return [];
  const onVisible = new Set<string>();
  const onRemoved = new Set<string>();
  for (const board of boards) {
    const target = excludedBoardIds.has(board.id) ? onRemoved : onVisible;
    for (const slot of board.slots) target.add(slot.rowId);
  }
  return rows
    .filter(
      (row) =>
        onRemoved.has(row.rowId) &&
        !onVisible.has(row.rowId) &&
        !alreadyListed.has(row.rowId) &&
        isolated.has(customScopeKey(row.unitType, row.roomLabel)),
    )
    .map((row) => ({
      unitType: row.unitType,
      roomLabel: row.roomLabel,
      rowId: row.rowId,
      itemName: row.itemName,
      sku: row.sku,
      costCode: row.costCode,
    }));
}

// The preview is derived on every read rather than read back from
// preview_json: from the stored rows — the record of what the sheet said at
// build time, which stay fixed — with the reviewer's edits applied on top
// (app/lib/autoboard/row-edits.ts). Both are pure functions of stored data, so
// a change to the slot rules reaches every existing project, and an edit shows
// the moment it is saved. preview_json is still written, for older readers and
// as a record of what the picker showed when the project was created, in the
// slimmer shape storableProjectJson stores.
function storedPreview(row: ProjectRow, edits: RowEdits): { rows: LibraryRow[]; preview: BoardsPreview } {
  const stored = JSON.parse(row.rows_json) as LibraryRow[];
  const rows = applyRowEdits(stored, edits);
  const customBoards = [...(edits.customBoards?.values() ?? [])];
  const preview = previewBoards(rows, { pins: edits.pins, customBoards });
  const excluded = new Set(edits.excludedBoards.keys());
  const left = rowsLeftByRemovedIsolatedBoards(
    rows,
    preview.boards,
    excluded,
    customBoards,
    new Set(preview.unmapped.map((entry) => entry.rowId)),
  );
  const visibleBoards = applyBoardTitles(excludeBoards(preview.boards, excluded), edits.boardTitles);
  return { rows, preview: { ...preview, boards: visibleBoards, unmapped: [...preview.unmapped, ...left] } };
}

function publicProject(row: ProjectRow, edits: RowEdits): AutoboardProject {
  const { rows, preview } = storedPreview(row, edits);
  return {
    id: row.id,
    name: row.name,
    sheetId: row.sheet_id,
    source: row.source,
    filter: JSON.parse(row.filter_json) as StoredProjectFilter,
    rowCount: rows.length,
    boardCount: preview.boards.length,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function detailFrom(row: ProjectRow, edits: RowEdits): AutoboardProjectDetail {
  return {
    ...publicProject(row, edits),
    ...storedPreview(row, edits),
    edits: {
      removed: [...edits.excluded.values()],
      removedBoards: [...edits.excludedBoards.values()],
      pins: Object.fromEntries(edits.pins),
      manualRowIds: edits.manual.map((manual) => manual.rowId),
      overrides: Object.fromEntries(edits.overrides ?? []),
      boardTitles: Object.fromEntries(edits.boardTitles ?? []),
      customBoards: Object.fromEntries(edits.customBoards ?? []),
    },
  };
}

async function detailFor(row: ProjectRow): Promise<AutoboardProjectDetail> {
  return detailFrom(row, await listRowEdits(row.id));
}

async function projectRow(id: string): Promise<ProjectRow | null> {
  const DB = await ensureProjectStorage();
  return (await DB.prepare("SELECT * FROM autoboard_projects WHERE id = ?").bind(id).first<ProjectRow>()) ?? null;
}

async function touchProject(id: string): Promise<void> {
  const DB = await ensureProjectStorage();
  await DB.prepare("UPDATE autoboard_projects SET updated_at = ? WHERE id = ?").bind(Date.now(), id).run();
}

// The sheets the token can read, newest first, for the sheet picker. A read:
// GET /sheets on Smartsheet's own API, with the token and nothing else.
export async function listAccessibleSheets(): Promise<SheetSummary[]> {
  return listSheets({ token: await smartsheetToken() });
}

// Reads a sheet and narrows it, without touching storage. The sheet picker uses
// this to show what is in a sheet before anyone commits to a project, along
// with the columns it found and how each maps, so an unrecognised header can
// be mapped by hand.
export async function stageSmartsheet(
  sheetId: string,
  filter: SubsectionFilter = {},
  columnMap?: ColumnMap,
): Promise<TabularInspection & { selectedRows: LibraryRow[] }> {
  const inspection = await inspectSmartsheet({
    token: await smartsheetToken(),
    sheetId,
    columnMap,
  });
  const selectedRows = filterRows(inspection.rows, filter);
  return { ...inspection, selectedRows };
}

// The CSV counterpart of stageSmartsheet. The text is bounded by inspectCsv
// (size, rows, columns, cell length) before any of it is parsed into rows.
export function stageCsv(input: {
  csvText: string;
  fileName?: string;
  filter?: SubsectionFilter;
  columnMap?: ColumnMap;
}): TabularInspection & { selectedRows: LibraryRow[] } {
  const inspection = inspectCsv({
    csvText: input.csvText,
    fileName: input.fileName,
    columnMap: input.columnMap,
  });
  const selectedRows = filterRows(inspection.rows, input.filter ?? {});
  return { ...inspection, selectedRows };
}

export async function readSheet(sheetId: string, filter: StoredProjectFilter = {}) {
  const staged = await stageSmartsheet(sheetId, filter, filter.columnMap);
  if (staged.missingRequired.length) {
    const actual = staged.columns.map((col) => `"${col.title}"`).join(", ");
    throw new Error(
      `Required columns [${staged.missingRequired.join(", ")}] could not be matched automatically. ` +
        `Sheet columns are: ${actual}. Map those columns in the import dialog before creating the project.`,
    );
  }
  return {
    rows: staged.selectedRows,
    allRows: staged.rows,
    gaps: staged.gaps,
    source: staged.source,
    effectiveMap: staged.effectiveMap,
  };
}

function assertStorable(rowsJson: string, previewJson: string) {
  const bytes = rowsJson.length + previewJson.length;
  if (bytes > MAX_STORED_JSON_BYTES) {
    throw new Error(
      `This selection is ${Math.round(bytes / 1000)} KB, over the ${Math.round(MAX_STORED_JSON_BYTES / 1000)} KB a ` +
        "project row can hold. Narrow it to fewer unit types or rooms and build one project per subsection.",
    );
  }
}

/**
 * The two JSON columns of a project row, checked against the cap. Every write
 * of rows_json / preview_json goes through here, so none can skip either step.
 *
 * preview_json is stored in origin/main's shape: each slot's and unfilled
 * slot's `candidates` and a declared board's `custom` flag are left out.
 * Nothing reads preview_json back — storedPreview derives the live preview,
 * with all of those, on every read — so it is kept only for older readers,
 * which never knew those fields, and as a record of what the picker showed.
 * Storing them would count against MAX_STORED_JSON_BYTES for nothing: they
 * make the preview a sixth to a third larger, enough to push a ~1,000-row
 * sheet that stored before over the cap, so it could no longer be created or
 * refreshed.
 */
function storableProjectJson(rows: LibraryRow[], preview: BoardsPreview): { rowsJson: string; previewJson: string } {
  const rowsJson = JSON.stringify(rows);
  const previewJson = JSON.stringify(previewForStorage(preview));
  assertStorable(rowsJson, previewJson);
  return { rowsJson, previewJson };
}

function previewForStorage(preview: BoardsPreview): BoardsPreview {
  return {
    ...preview,
    boards: preview.boards.map((board) => {
      const stored = {
        ...board,
        slots: board.slots.map((slot) => {
          const kept = { ...slot };
          delete kept.candidates;
          return kept;
        }),
        unfilledSlots: board.unfilledSlots.map((slot) => {
          const kept = { ...slot };
          delete kept.candidates;
          return kept;
        }),
      };
      delete stored.custom;
      return stored;
    }),
  };
}

// The filter as stored: only the parts that narrow anything, and a column map
// only once it has been validated.
function storedFilter(filter: SubsectionFilter | undefined, columnMap: ColumnMap | undefined): StoredProjectFilter {
  return {
    ...(filter?.unitTypes?.length ? { unitTypes: filter.unitTypes } : {}),
    ...(filter?.rooms?.length ? { rooms: filter.rooms } : {}),
    ...(columnMap ? { columnMap } : {}),
  };
}

async function insertProject(row: ProjectRow): Promise<void> {
  const DB = await ensureProjectStorage();
  await DB.prepare(
    `INSERT INTO autoboard_projects
       (id, name, sheet_id, source, filter_json, rows_json, preview_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.id, row.name, row.sheet_id, row.source, row.filter_json,
      row.rows_json, row.preview_json, row.created_at, row.updated_at,
    )
    .run();
}

// Boards a person unticked in the picker before creating the project start
// out removed, exactly as if each had been removed afterwards: restorable from
// the Removed boards list.
async function applyInitialExclusions(
  row: ProjectRow,
  preview: BoardsPreview,
  excludedBoardIds?: string[],
): Promise<AutoboardProjectDetail> {
  const excludedSet = new Set(excludedBoardIds ?? []);
  if (excludedSet.size) {
    const snapshots: RemovedBoardSnapshot[] = preview.boards
      .filter((board) => excludedSet.has(board.id))
      .map((board) => ({
        id: board.id,
        title: board.title,
        unitType: board.unitType,
        roomLabel: board.roomLabel,
        kindLabel: board.kindLabel,
      }));
    if (snapshots.length) {
      await setBoardsExcludedBatch(row.id, snapshots);
      return detailFor(row);
    }
  }
  return detailFrom(row, emptyRowEdits());
}

export async function createProject(input: {
  name: string;
  sheetId: string;
  filter?: StoredProjectFilter;
  excludedBoardIds?: string[];
}): Promise<AutoboardProjectDetail> {
  await ensureProjectStorage();
  const rawFilter = input.filter ?? {};
  const filter = storedFilter(rawFilter, validateColumnMap(rawFilter.columnMap));
  const { rows, source } = await readSheet(input.sheetId, filter);
  const preview = previewBoards(rows);
  const { rowsJson, previewJson } = storableProjectJson(rows, preview);

  const now = Date.now();
  const row: ProjectRow = {
    id: projectId(),
    name: input.name.trim() || `Sheet ${input.sheetId}`,
    sheet_id: input.sheetId,
    source,
    filter_json: JSON.stringify(filter),
    rows_json: rowsJson,
    preview_json: previewJson,
    created_at: now,
    updated_at: now,
  };
  await insertProject(row);
  return applyInitialExclusions(row, preview, input.excludedBoardIds);
}

/**
 * A project from an uploaded or pasted CSV schedule.
 *
 * The text is bounded and parsed by inspectCsv, mapped through the column map
 * a person confirmed, and stored like a sheet reading, through the same
 * assertStorable cap. Like an imported project it has no sheet behind it, so
 * refreshProject refuses it and adding a row stores a manual row.
 */
export async function createCsvProject(input: {
  name: string;
  csvText: string;
  fileName?: string;
  columnMap?: ColumnMap;
  filter?: SubsectionFilter;
  excludedBoardIds?: string[];
}): Promise<AutoboardProjectDetail> {
  await ensureProjectStorage();
  const validatedMap = validateColumnMap(input.columnMap);
  const staged = stageCsv({
    csvText: input.csvText,
    fileName: input.fileName,
    filter: input.filter,
    columnMap: validatedMap,
  });
  if (staged.missingRequired.length) {
    throw new Error(
      `Map the required columns [${staged.missingRequired.join(", ")}] before creating the project.`,
    );
  }
  if (!staged.selectedRows.length) {
    throw new Error("No usable rows matched your selection — check Unit Type, Room, and Item Name mappings.");
  }

  const preview = previewBoards(staged.selectedRows);
  const { rowsJson, previewJson } = storableProjectJson(staged.selectedRows, preview);

  const now = Date.now();
  const defaultName = input.fileName?.replace(/\.csv$/i, "").trim() || "CSV Schedule";
  const row: ProjectRow = {
    id: projectId(),
    name: input.name.trim() || defaultName,
    // No sheet to refresh from, as for createProjectFromRows.
    sheet_id: "",
    source: staged.source,
    filter_json: JSON.stringify(storedFilter(input.filter, validatedMap)),
    rows_json: rowsJson,
    preview_json: previewJson,
    created_at: now,
    updated_at: now,
  };
  await insertProject(row);
  return applyInitialExclusions(row, preview, input.excludedBoardIds);
}

/**
 * A project from rows supplied directly, rather than read from a sheet.
 *
 * This is how a tracked project definition (scripts/autoboard/projects/) gets
 * onto the web board: those projects have no Smartsheet of their own, which is
 * the whole reason they exist as files. The rows are normalized and gap-checked
 * by the SAME collectRows the sheet reader uses, so a hand-supplied row cannot
 * enter in a shape the sheet path would have rejected.
 *
 * `source` is recorded verbatim so a stored project always says where it came
 * from; refreshProject deliberately does not work on one of these, because
 * there is no sheet to re-read.
 */
export async function createProjectFromRows(input: {
  name: string;
  rows: unknown[];
  source?: string;
  filter?: SubsectionFilter;
  excludedBoardIds?: string[];
}): Promise<AutoboardProjectDetail> {
  await ensureProjectStorage();
  if (!Array.isArray(input.rows) || !input.rows.length) throw new Error("Give at least one row.");
  if (input.rows.length > MAX_IMPORTED_ROWS) throw new Error("Row import limit is 5,000 rows.");

  const gaps = emptyGaps();
  const collected = collectRows(input.rows as Record<string, unknown>[], gaps);
  const filter = storedFilter(input.filter, undefined);
  const rows = filterRows(collected, filter);
  if (!rows.length) {
    throw new Error(
      "None of those rows were usable — each needs an item name, a unit type and a room type.",
    );
  }
  const preview = previewBoards(rows);
  const { rowsJson, previewJson } = storableProjectJson(rows, preview);

  const now = Date.now();
  const row: ProjectRow = {
    id: projectId(),
    name: input.name.trim() || "Imported project",
    // No sheet to refresh from. Stored empty rather than faked, so a refresh
    // fails loudly instead of silently reading someone else's sheet.
    sheet_id: "",
    source: input.source?.trim() || "imported rows",
    filter_json: JSON.stringify(filter),
    rows_json: rowsJson,
    preview_json: previewJson,
    created_at: now,
    updated_at: now,
  };
  await insertProject(row);
  return applyInitialExclusions(row, preview, input.excludedBoardIds);
}

/**
 * A project with nothing in it yet: no sheet, no rows. Everything it will hold
 * is added by hand (addProjectRow), stored as manual rows beside it, and it
 * builds boards from those exactly as a sheet-backed project builds from its
 * reading. Like an imported project it has no sheet to refresh from.
 */
export async function createBlankProject(input: { name: string }): Promise<AutoboardProjectDetail> {
  await ensureProjectStorage();
  const { rowsJson, previewJson } = storableProjectJson([], previewBoards([]));
  const now = Date.now();
  const row: ProjectRow = {
    id: projectId(),
    name: input.name.trim() || "Untitled project",
    sheet_id: "",
    source: "blank project",
    filter_json: JSON.stringify({}),
    rows_json: rowsJson,
    preview_json: previewJson,
    created_at: now,
    updated_at: now,
  };
  await insertProject(row);
  return detailFrom(row, emptyRowEdits());
}

export async function listProjects(): Promise<AutoboardProject[]> {
  const DB = await ensureProjectStorage();
  const [result, edits] = await Promise.all([
    DB.prepare("SELECT * FROM autoboard_projects ORDER BY updated_at DESC").all<ProjectRow>(),
    listAllRowEdits(),
  ]);
  return result.results.map((row) => publicProject(row, edits.get(row.id) ?? emptyRowEdits()));
}

export async function getProject(id: string): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  return row ? detailFor(row) : null;
}

export async function deleteProject(id: string): Promise<boolean> {
  const DB = await ensureProjectStorage();
  // Photos first: a project row deleted while its photos remain leaves R2
  // objects nothing will ever reference again.
  await deleteProjectPhotos(id);
  await deleteProjectBoardState(id);
  await deleteProjectRenders(id);
  await deleteProjectRowEdits(id);
  const result = await DB.prepare("DELETE FROM autoboard_projects WHERE id = ?").bind(id).run();
  return Boolean(result.meta?.changes);
}

// ---------------------------------------------------------------------------
// Row edits: add, remove, restore, pin, override, move
// ---------------------------------------------------------------------------

/**
 * The form for adding a row to a project.
 *
 * A project with a sheet gets one field per sheet column — the sheet's own
 * picklists as dropdowns, its existing values as suggestions — because the row
 * is going INTO the sheet. A project without one gets the fields a row needs
 * to build a board, with suggestions drawn from the rows it already has and
 * the boards it shows. `localOnly` asks for that second form on a sheet-backed
 * project, for a row kept in this project and never written to the sheet.
 */
export type RowForm = {
  mode: "sheet" | "manual";
  fields: RowField[];
  /** What to write the row into, so the UI can say so before the person does. */
  target: string;
};

const MANUAL_FIELDS: Omit<RowField, "suggestions">[] = [
  { key: "itemName", label: "Item", kind: "text", required: true, options: [], field: "itemName" },
  { key: "unitType", label: "Unit type", kind: "text", required: true, options: [], field: "unitType" },
  { key: "roomType", label: "Room", kind: "text", required: true, options: [], field: "roomType" },
  {
    key: "costCode",
    label: "Cost code",
    kind: "text",
    required: false,
    options: [],
    field: "costCode",
    // The slot rules key some slots on cost code as well as name (match.ts):
    // a faucet without "11 45" lands in Not placed. Saying so here beats a
    // person wondering why their faucet is not on the board.
    hint: "Some slots match by cost code: 11 45 plumbing fixtures, 09 00 hardware, 26 51 lighting. Leave it blank and pin the item to a slot if unsure.",
  },
  { key: "sku", label: "SKU", kind: "text", required: false, options: [], field: "sku" },
  { key: "qty", label: "Qty", kind: "text", required: false, options: [], field: "qty" },
  { key: "reference", label: "Reference URL", kind: "text", required: false, options: [], field: "reference" },
  { key: "status", label: "Status", kind: "select", required: false, options: ["", "preferred", "alternative", "pending"], field: "status" },
];

function distinct(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

export async function projectRowForm(id: string, options: { localOnly?: boolean } = {}): Promise<RowForm | null> {
  const row = await projectRow(id);
  if (!row) return null;
  if (row.sheet_id && !options.localOnly) {
    const sheet = await fetchSheet({ token: await smartsheetToken(), sheetId: row.sheet_id });
    return { mode: "sheet", fields: sheetSchema(sheet), target: `Smartsheet ${row.sheet_id}` };
  }
  const { rows, preview } = storedPreview(row, await listRowEdits(id));
  const suggestions: Record<string, string[]> = {
    unitType: distinct([
      ...rows.map((entry) => entry.unitType),
      ...preview.boards.map((board) => board.unitType),
    ]),
    roomType: distinct([
      ...rows.map((entry) => entry.roomOriginal || entry.roomLabel),
      ...preview.boards
        .filter((board) => board.collageType !== "lighting_collage")
        .map((board) => board.roomLabel),
    ]),
    costCode: distinct(rows.map((entry) => entry.costCode)),
  };
  return {
    mode: "manual",
    fields: MANUAL_FIELDS.map((field) => ({ ...field, suggestions: suggestions[field.key] ?? [] })),
    target: "this project",
  };
}

export type AddedProjectRow = {
  rowId: string;
  /** Whether the row is now in this project. A sheet row outside the project's filter is in the sheet but not here. */
  inProject: boolean;
  where: string;
};

function wantsPin(pin: unknown): boolean {
  return pin !== undefined && pin !== null && pin !== "";
}

/**
 * Adds a row. With a sheet behind the project the row is written into the
 * sheet, filed under its unit type and room (sheet-write.ts), and the project
 * is re-read so the new row arrives with its real row id, the way every other
 * row does. Without one — or with `localOnly`, a person's explicit choice — the
 * row is stored beside the project as a manual row and the sheet is not
 * touched. A `pin` is validated before anything is written, so a bad pin
 * cannot leave a row in the sheet behind an error.
 */
export async function addProjectRow(
  id: string,
  values: Record<string, unknown>,
  options: { localOnly?: boolean; pin?: unknown } = {},
): Promise<{ project: AutoboardProjectDetail; added: AddedProjectRow } | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const pin = wantsPin(options.pin) ? validatePin(options.pin) : null;

  if (row.sheet_id && !options.localOnly) {
    const added = await addSheetRow({ token: await smartsheetToken(), sheetId: row.sheet_id, values });
    if (pin) await setRowPin(id, added.rowId, pin);
    const project = await refreshProject(id);
    if (!project) return null;
    const inProject = project.rows.some((entry) => entry.rowId === added.rowId);
    const at = added.rowNumber === null ? "" : ` as row ${added.rowNumber}`;
    const where = added.placement.after
      ? `Written to the sheet${at}, ${added.placement.reason} (after "${added.placement.after.itemName}").`
      : `Written to the bottom of the sheet${at}: ${added.placement.reason}.`;
    return {
      project,
      added: {
        rowId: added.rowId,
        inProject,
        where: inProject
          ? where
          : `${where} It is not in this project: the project's filter leaves out its unit type or room.`,
      },
    };
  }

  const manual = await addManualRow(id, values);
  if (pin) await setRowPin(id, manual.rowId, pin);
  await touchProject(id);
  const project = await detailFor((await projectRow(id)) ?? row);
  return { project, added: { rowId: manual.rowId, inProject: true, where: "Added to this project." } };
}

// The row as the project currently knows it, edits included, so a removal
// snapshots what the person saw and a pin targets a row that exists.
async function knownRow(row: ProjectRow, rowId: string): Promise<LibraryRow | undefined> {
  const edits = await listRowEdits(row.id);
  const stored = JSON.parse(row.rows_json) as LibraryRow[];
  return [...stored, ...edits.manual].find((entry) => entry.rowId === rowId) ?? edits.excluded.get(rowId);
}

function rowIsKnown(row: ProjectRow, edits: RowEdits, rowId: string): boolean {
  const stored = JSON.parse(row.rows_json) as LibraryRow[];
  return [...stored, ...edits.manual].some((entry) => entry.rowId === rowId) || edits.excluded.has(rowId);
}

export async function setProjectRowExcluded(
  id: string,
  rowId: string,
  excluded: boolean,
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  if (excluded) {
    const known = await knownRow(row, rowId);
    if (!known) throw new Error("That row is not in this project.");
    await setRowExcluded(id, rowId, known);
  } else {
    await setRowExcluded(id, rowId, null);
  }
  return detailFor(row);
}

// A board as the project currently knows it: found on the (not-yet-excluded)
// preview, or in the snapshot from a previous removal — a restore does not
// need the board to still exist, only to have existed once.
async function knownBoard(row: ProjectRow, boardId: string): Promise<RemovedBoardSnapshot | undefined> {
  const edits = await listRowEdits(row.id);
  const { preview } = storedPreview(row, edits);
  const board = preview.boards.find((entry) => entry.id === boardId);
  if (board) return { id: board.id, title: board.title, unitType: board.unitType, roomLabel: board.roomLabel, kindLabel: board.kindLabel };
  return edits.excludedBoards.get(boardId);
}

/**
 * Removes a board entirely, distinct from removing a row: the board's rows
 * stay in the project (and still count toward any other board they belong
 * to), only this one board's card disappears from both the preview and the
 * built boards, in both views alike (storedPreview and buildProjectBoards
 * apply the same excludedBoards set). Board STATE (instruction, notes,
 * render options) lives in a separate table and is untouched, so restoring a
 * board brings it back exactly as it was left.
 */
export async function setProjectBoardExcluded(
  id: string,
  boardId: string,
  excluded: boolean,
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  if (excluded) {
    const known = await knownBoard(row, boardId);
    if (!known) throw new Error("That board is not in this project.");
    await setBoardExcluded(id, boardId, known);
  } else {
    await setBoardExcluded(id, boardId, null);
  }
  return detailFor(row);
}

export async function setProjectRowPin(
  id: string,
  rowId: string,
  pin: unknown | null,
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  if (pin !== null && pin !== undefined && pin !== "" && !(await knownRow(row, rowId))) {
    throw new Error("That row is not in this project.");
  }
  await setRowPin(id, rowId, pin);
  return detailFor(row);
}

// A person's correction to a row's fields, kept beside the project and applied
// on every read (applyRowEdits). Never written to the sheet: a refresh re-reads
// the sheet and the override still sits on top.
export async function setProjectRowOverride(
  id: string,
  rowId: string,
  override: unknown | null,
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const edits = await listRowEdits(row.id);
  if (override !== null && override !== undefined && !rowIsKnown(row, edits, rowId)) {
    throw new Error("That row is not in this project.");
  }
  await setRowOverride(id, rowId, override, edits.overrides?.get(rowId));
  return detailFor(row);
}

// Room labels a row can carry only because a move put it there: the scopes of
// the lighting boards, which span a unit rather than name a room.
const LIGHTING_SCOPE_SLUG = slugify(LIGHTING_SCOPE_LABEL);
const UNIT_WIDE_LIGHTING_SLUGS = new Set([
  LIGHTING_SCOPE_SLUG,
  ...LIGHTING_TIERS.map((tier) => slugify(lightingScopeLabel(tier))),
]);

// The untiered "All Rooms" board or a Good/Better/Best tier board. Not an
// alternate scheme ("All Rooms — Alt 1"): that is an isolated scope, which a
// row joins by taking its room label.
function isUnitWideLightingScope(roomLabel: string): boolean {
  return UNIT_WIDE_LIGHTING_SLUGS.has(slugify(roomLabel));
}

function isLightingScope(roomLabel: string): boolean {
  const slug = slugify(roomLabel);
  return slug === LIGHTING_SCOPE_SLUG || slug.startsWith(`${LIGHTING_SCOPE_SLUG}-`);
}

const sameText = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The override a move leaves on a row, from the row as it stands (`base`, its
 * stored or hand-added fields, and `current`, its override) and the patch the
 * move sends (the target board's unit type and room, plus whatever else).
 *
 * A move only changes the unit type or room when the target board is in a
 * different one. Moving between boards of the row's own room is a pin and
 * nothing else, and moving back to the room (or unit) the row has on the sheet
 * drops that part of the override, so no override is written that would hold
 * the row there after the sheet changes it.
 *
 * The unit-wide lighting boards (untiered, or a tier's) are not a room: a
 * fixture is on them because of what it is, wherever it is. A move onto one
 * keeps the row's real room — taking "All Rooms" as its room would take it off
 * its room's boards and name it "All Rooms …" in the prompt — and changes only
 * its unit type, if the board is another unit's. A row whose room is a
 * lighting scope only because an earlier move put it on an alternate scheme
 * gets its real room back. A row that was made on an alternate scheme (a
 * duplicate's copy) has no real room, so it takes the board's, as before.
 * An alternate lighting scheme ("All Rooms — Alt N") is isolated by room
 * label, so a move onto one takes that label, as before.
 */
function moveOverride(base: LibraryRow, current: RowOverride | undefined, patch: RowOverride): RowOverride | null {
  const next: RowOverride = { ...current, ...patch };
  const keep = (field: "unitType" | "roomType") => {
    if (current?.[field] !== undefined) next[field] = current[field];
    else delete next[field];
  };
  const unitNow = current?.unitType?.trim() || base.unitType;
  const roomNow = current?.roomType?.trim() ? normalizeRoomLabel(current.roomType) : base.roomLabel;

  if (patch.roomType !== undefined) {
    if (isUnitWideLightingScope(patch.roomType)) {
      if (!isLightingScope(roomNow)) keep("roomType");
      else if (!isLightingScope(base.roomLabel)) delete next.roomType;
    } else if (sameText(normalizeRoomLabel(patch.roomType), base.roomLabel)) {
      delete next.roomType;
    } else if (sameText(normalizeRoomLabel(patch.roomType), roomNow)) {
      keep("roomType");
    }
  }
  if (patch.unitType !== undefined) {
    if (sameText(patch.unitType, base.unitType)) delete next.unitType;
    else if (sameText(patch.unitType, unitNow)) keep("unitType");
  }
  return Object.keys(next).length ? next : null;
}

// Moves a row to another board: a pin to the target slot and, when the board
// is in another unit or room, an override of the row's unit type / room
// (moveOverride), written together in one batch so the row is never left
// half-moved. Local only, like every edit here except adding a row.
export async function moveProjectRow(
  id: string,
  rowId: string,
  input: { override?: unknown | null; pin?: unknown | null },
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const edits = await listRowEdits(row.id);
  const stored = JSON.parse(row.rows_json) as LibraryRow[];
  const base = [...stored, ...edits.manual].find((entry) => entry.rowId === rowId) ?? edits.excluded.get(rowId);
  if (!base) throw new Error("That row is not in this project.");

  const currentOverride = edits.overrides?.get(rowId);
  let nextOverride: RowOverride | null = currentOverride ?? null;
  if (input.override !== undefined) {
    if (input.override === null) {
      nextOverride = null;
    } else {
      nextOverride = moveOverride(base, currentOverride, validateRowOverride(input.override));
    }
  }

  let nextPin: SlotPin | null = edits.pins.get(rowId) ?? null;
  if (input.pin !== undefined) {
    nextPin = input.pin === null || input.pin === "" ? null : validatePin(input.pin);
  }

  await moveRowBatch(id, rowId, nextOverride, nextPin);
  return detailFor(row);
}

// ---------------------------------------------------------------------------
// Boards: declared, duplicated, retitled, slot swaps, bulk remove / restore
// ---------------------------------------------------------------------------

// A declared board's id has to be new to the project. Storing one is an
// upsert that also clears a removal (putCustomBoard, cloneBoardEditsBatch), so
// an id that matches a board on the preview — automatic or declared — would
// silently take that board over (its title, slot rules and tile gate), and one
// that matches a removed board would silently bring it back. Both are refused;
// a removed board is brought back from the Removed boards list, which restores
// it exactly as it was.
function assertNewBoardId(
  board: CustomBoardDef,
  preview: BoardsPreview,
  edits: RowEdits,
): void {
  const scope = `${board.unitType} · ${board.roomLabel}`;
  const removed = edits.excludedBoards.get(board.id);
  if (removed) {
    throw new Error(
      `${scope} already has this board, removed ("${removed.title}"). Restore it from the Removed boards list, ` +
        `or name an alternate such as "${board.roomLabel} — Alt 1".`,
    );
  }
  const existing = preview.boards.find((entry) => entry.id === board.id);
  if (existing || edits.customBoards?.has(board.id)) {
    const title = existing?.title ?? edits.customBoards?.get(board.id)?.title ?? board.id;
    throw new Error(
      `${scope} already has this board ("${title}"). Name an alternate such as "${board.roomLabel} — Alt 1".`,
    );
  }
}

// A board a person declares (validateCustomBoard): a scope the automatic rules
// would not build, or an alternate scheme. Stored beside the project; the sheet
// is not touched.
export async function createCustomProjectBoard(
  id: string,
  input: unknown,
): Promise<{ project: AutoboardProjectDetail; boardId: string } | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const edits = await listRowEdits(row.id);
  assertNewBoardId(validateCustomBoard(input), storedPreview(row, edits).preview, edits);
  const custom = await putCustomBoard(id, input);
  await touchProject(id);
  const project = await detailFor((await projectRow(id)) ?? row);
  return { project, boardId: custom.id };
}

/**
 * Duplicates a board as an alternate scheme ("<Room> — Alt N", or a label the
 * person gives): an isolated declared board, with a hand-added copy of each
 * placed row pinned to the same slot, the rows' photos (records only; the R2
 * objects are shared, see cloneRowPhotos) and the board's notes, hero and
 * render options carried across. Everything is local to the project: the
 * copies are manual rows and nothing is written to the sheet.
 */
export async function duplicateProjectBoard(
  id: string,
  sourceBoardId: string,
  options: { roomSuffix?: unknown; title?: unknown } = {},
): Promise<{ project: AutoboardProjectDetail; boardId: string } | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const edits = await listRowEdits(row.id);
  const { rows, preview } = storedPreview(row, edits);
  const sourceBoard = preview.boards.find((board) => board.id === sourceBoardId);
  if (!sourceBoard) throw new Error("That board is not in this project.");

  const baseRoom = sourceBoard.roomLabel.replace(/\s*—\s*Alt\s*\d+$/i, "").trim();
  const existingBoardIds = new Set([
    ...preview.boards.map((board) => board.id),
    ...(edits.customBoards ? [...edits.customBoards.keys()] : []),
    ...edits.excludedBoards.keys(),
  ]);

  const rawSuffix = typeof options.roomSuffix === "string" ? options.roomSuffix.replace(/\s+/g, " ").trim() : "";
  let nextRoomLabel = "";
  if (rawSuffix) {
    // Allow either a short suffix ("Alt 2", "Scheme B") or a full room label ("Primary Bath — Scheme B").
    const cleanSuffix = rawSuffix.replace(/^[—-]\s*/, "").trim();
    const includesBaseKind =
      (sourceBoard.collageType === "lighting_collage" && /\ball rooms\b/i.test(cleanSuffix)) ||
      ((sourceBoard.collageType === "kitchen_material_palette" || sourceBoard.collageType === "appliance_collage") &&
        /\bkitchen\b|\bpantry\b|\bbar\b/i.test(cleanSuffix)) ||
      ((sourceBoard.collageType === "bathroom_fixture_collage" || sourceBoard.collageType === "bathroom_tile_collage") &&
        /\bbath\b|\bpowder\b|\bensuite\b/i.test(cleanSuffix));
    nextRoomLabel = includesBaseKind ? cleanSuffix : `${baseRoom} — ${cleanSuffix}`;
  } else {
    for (let counter = 1; counter < 100; counter += 1) {
      const candidate = `${baseRoom} — Alt ${counter}`;
      const candidateCheck = validateCustomBoard({
        unitType: sourceBoard.unitType,
        roomLabel: candidate,
        collageType: sourceBoard.collageType,
        isolateScope: true,
      });
      if (!existingBoardIds.has(candidateCheck.id)) {
        nextRoomLabel = candidate;
        break;
      }
    }
    // Never fall through to an empty label: validateCustomBoard would read it
    // as the board type's default room, not as an alternate.
    if (!nextRoomLabel) throw new Error("This board has no free alternate label left. Name the scheme instead.");
  }

  const requestedTitle = typeof options.title === "string" ? options.title.replace(/\s+/g, " ").trim() : "";
  const customBoard = validateCustomBoard({
    unitType: sourceBoard.unitType,
    roomLabel: nextRoomLabel,
    collageType: sourceBoard.collageType,
    ...(requestedTitle ? { title: requestedTitle } : {}),
    isolateScope: true,
  });

  // The "Alt N" search above already skips every id the project has, removed
  // ones included; a label the person gave is held to the same rule.
  assertNewBoardId(customBoard, preview, edits);

  const rowById = new Map(rows.map((entry) => [entry.rowId, entry]));
  const clonedRows: { row: LibraryRow; pin: SlotPin }[] = [];
  const rowIdPairs: { fromRowId: string; toRowId: string }[] = [];
  const slotIdMap = new Map<string, string>();

  for (const slot of sourceBoard.slots) {
    const srcRow = rowById.get(slot.rowId);
    if (!srcRow) continue;
    const cloned = manualRow({
      itemName: srcRow.itemName,
      unitType: customBoard.unitType,
      roomType: customBoard.roomLabel,
      costCode: srcRow.costCode,
      sku: srcRow.sku,
      qty: srcRow.qty,
      reference: srcRow.reference,
      // The copy is the scheme's choice for its slot, whatever the original
      // was marked, so an "alternative" is not held back on its own board.
      status: srcRow.status === "alternative" ? "preferred" : srcRow.status,
    });
    const pin: SlotPin =
      customBoard.collageType === "lighting_collage"
        ? { collageType: "lighting_collage", slotId: "light_fixture" }
        : { collageType: customBoard.collageType, slotId: slot.slotId };
    clonedRows.push({ row: cloned, pin });
    rowIdPairs.push({ fromRowId: srcRow.rowId, toRowId: cloned.rowId });
    slotIdMap.set(
      slot.slotId,
      customBoard.collageType === "lighting_collage" ? lightingSlotId(cloned) : slot.slotId,
    );
  }

  await cloneBoardEditsBatch({ projectId: id, customBoard, clonedRows });
  await cloneRowPhotos(id, rowIdPairs);

  const states = await listBoardState(id);
  const srcState = states.get(sourceBoard.id);
  if (srcState) {
    const mappedNotes: Record<string, string> = {};
    for (const [oldSlotId, note] of Object.entries(srcState.notes)) {
      mappedNotes[slotIdMap.get(oldSlotId) ?? oldSlotId] = note;
    }
    const mappedHero = srcState.heroItemId ? slotIdMap.get(srcState.heroItemId) ?? srcState.heroItemId : null;
    await saveBoardState(id, customBoard.id, {
      instruction: srcState.instruction,
      heroItemId: mappedHero,
      quality: srcState.quality,
      background: srcState.background,
      notes: mappedNotes,
    });
  }

  await touchProject(id);
  const project = await detailFor((await projectRow(id)) ?? row);
  return { project, boardId: customBoard.id };
}

// Makes one row the winner of a slot in one step: the competing pins on that
// slot in the same room are cleared and the winner is pinned (and restored, if
// it had been removed), in one batch.
export async function swapProjectSlotWinner(
  id: string,
  params: {
    unitType: unknown;
    roomLabel: unknown;
    collageType: unknown;
    slotId: unknown;
    rowId: unknown;
  },
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const winnerRowId = String(params.rowId ?? "").trim();
  if (!winnerRowId) throw new Error("Choose an item to place in this slot.");

  const edits = await listRowEdits(row.id);
  if (!rowIsKnown(row, edits, winnerRowId)) throw new Error("That item is not in this project.");

  const stored = JSON.parse(row.rows_json) as LibraryRow[];
  const rows = applyRowEdits(stored, edits);
  const { clearRowIds, pin } = swapSlotWinnerPins({
    rows,
    pins: edits.pins,
    unitType: String(params.unitType ?? ""),
    roomLabel: String(params.roomLabel ?? ""),
    collageType: String(params.collageType ?? "") as CollageType,
    slotId: String(params.slotId ?? ""),
    winnerRowId,
  });

  await swapSlotPinBatch(id, clearRowIds, winnerRowId, pin);
  return detailFor(row);
}

export async function setProjectBoardTitle(
  id: string,
  boardId: string,
  title: string | null,
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  await setBoardTitle(id, boardId, title);
  return detailFor(row);
}

export async function excludeProjectBoardsBulk(
  id: string,
  boardIds: string[],
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const edits = await listRowEdits(row.id);
  const { preview } = storedPreview(row, edits);
  const wanted = new Set(boardIds);
  const snapshots: RemovedBoardSnapshot[] = preview.boards
    .filter((board) => wanted.has(board.id))
    .map((board) => ({
      id: board.id,
      title: board.title,
      unitType: board.unitType,
      roomLabel: board.roomLabel,
      kindLabel: board.kindLabel,
    }));
  if (snapshots.length) await setBoardsExcludedBatch(id, snapshots);
  return detailFor(row);
}

// Removes every automatic board with nothing placed on it. A declared board
// is kept even when empty: a person made it to fill.
export async function excludeEmptyProjectBoards(id: string): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  const edits = await listRowEdits(row.id);
  const { preview } = storedPreview(row, edits);
  const emptyIds = preview.boards
    .filter((board) => board.slots.length === 0 && !board.custom)
    .map((board) => board.id);
  return excludeProjectBoardsBulk(id, emptyIds);
}

export async function restoreProjectBoardsBulk(
  id: string,
  boardIds: string[],
): Promise<AutoboardProjectDetail | null> {
  const row = await projectRow(id);
  if (!row) return null;
  await restoreBoardsBatch(id, boardIds);
  return detailFor(row);
}

/**
 * The real boards, built from the photos a person selected.
 *
 * This is the payoff of the preview step and the edge half of buildBoards'
 * injected-resolver contract: the resolver must be SYNCHRONOUS, so the async
 * lookup happens once, up front, and what buildBoards receives is a plain Map
 * read. A row with no selected photo yields no images, so buildBoards records it
 * in gaps.imagelessItems and leaves the slot empty — exactly as it does on the
 * CLI when a library folder is empty.
 */
export type BuiltBoard = Board & {
  state: BoardState;
  /** Hash of everything the model sees. A render is current only while it matches. */
  selectionHash: string;
  renderOptions: { quality: string; background: string };
  /** Recorded on every render, so a board can say which of its renders are stale. */
  renderOptionsHash: string;
  /** The prompt this board would send, from the app's own builder. */
  prompt: string;
  referenceCount: number;
};

// Reference images here are /api/autoboard/photos/<id> urls, never filesystem
// paths, so the last path segment IS the name. The CLI injects node:path's
// basename instead, because its locations are Windows paths.
const urlBasename = (location: string) => location.split("/").pop() ?? location;

export async function buildProjectBoards(
  project: AutoboardProjectDetail,
): Promise<{ boards: BuiltBoard[]; gaps: Gaps }> {
  const [byRow, state] = await Promise.all([selectedImagesByRow(project.id), listBoardState(project.id)]);
  const gaps = emptyGaps();
  const pins = new Map(Object.entries(project.edits.pins));
  const customBoards = Object.values(project.edits.customBoards ?? {});
  const { boards: builtBoards } = buildBoards(project.rows, {
    resolveImages: (rowId) => byRow.get(rowId) ?? [],
    gaps,
    pins,
    customBoards,
  });
  const excluded = new Set(project.edits.removedBoards.map((entry) => entry.id));
  const boards = applyBoardTitles(excludeBoards(builtBoards, excluded), project.edits.boardTitles);
  // Rows a removed isolated board leaves on no board, judged on the preview's
  // slots: a built board lists only the items that have a photo.
  if (excluded.size && customBoards.some((entry) => entry.isolateScope)) {
    const listed = new Set((gaps.unmappedItems as { rowId?: string }[]).map((entry) => String(entry.rowId ?? "")));
    gaps.unmappedItems.push(
      ...rowsLeftByRemovedIsolatedBoards(
        project.rows,
        previewBoards(project.rows, { pins, customBoards }).boards,
        excluded,
        customBoards,
        listed,
      ),
    );
  }

  return {
    gaps,
    boards: boards.map((board) => {
      const boardState = state.get(board.id) ?? emptyBoardState(board.id);
      // The reviewer's decisions are applied to a COPY. They are stored per
      // board and survive a sheet refresh, so they must not be written back
      // into the rows a refresh replaces.
      const withState: Board = {
        ...board,
        heroItemId: boardState.heroItemId ?? undefined,
        renderOptions: {
          ...(boardState.quality ? { quality: boardState.quality } : {}),
          ...(boardState.background ? { background: boardState.background } : {}),
        },
        items: board.items.map((item) => ({ ...item, note: boardState.notes[item.slotId] ?? undefined })),
      };
      const renderOptions = resolveRenderOptions(withState, "draft");
      // boardForRender is what the model actually receives: it folds each
      // slot's note in and hangs the board instruction off the hero item.
      const payload = boardPayload(boardForRender(withState, boardState.instruction), DEFAULT_VARIANTS[0], {
        ...renderOptions,
        basename: urlBasename,
      });
      return {
        ...withState,
        state: boardState,
        selectionHash: selectionHash(withState, boardState.instruction),
        renderOptions,
        renderOptionsHash: renderOptionsHash(renderOptions),
        prompt: buildGenerationPrompt(payload as never),
        referenceCount: withState.items.reduce((sum, item) => sum + item.images.length, 0),
      };
    }),
  };
}

// A built board's renderOptions are the DRAFT stage's resolved options (what
// the card shows). A render needs the options the reviewer actually saved, so
// each stage can fall back to its own default (confirm medium, final high)
// rather than inheriting the draft's "low".
function boardWithSavedOptions(board: BuiltBoard): Board {
  return {
    ...board,
    renderOptions: {
      ...(board.state.quality ? { quality: board.state.quality } : {}),
      ...(board.state.background ? { background: board.state.background } : {}),
    },
  };
}

export type ProjectRenderRequest = {
  kind?: RenderKind;
  variant?: Variant;
  sourceRenderId?: string;
  /** A quality for this render. Saved to the board first when it changes what the board would use. */
  quality?: string;
};

export type ProjectRenderOutcome =
  | { ok: true; render: BoardRender }
  | { ok: false; missing: "project" | "board" };

async function findBuiltBoard(id: string, boardId: string): Promise<ProjectRenderOutcome | BuiltBoard> {
  const project = await getProject(id);
  if (!project) return { ok: false, missing: "project" };
  const board = (await buildProjectBoards(project)).boards.find((entry) => entry.id === boardId);
  return board ?? { ok: false, missing: "board" };
}

/**
 * Renders one stage of a board. This SPENDS MONEY.
 *
 * A requested quality is not passed to the render as an override. When it
 * changes the quality the board would render this stage at, it is SAVED to the
 * board first — a failed save throws and nothing is rendered — and the board
 * is rebuilt from what was saved, so the render's recorded options hash is the
 * board's own and the new render is current, not stale, the moment it lands.
 * Saved as null when the quality is the stage's own default, which keeps the
 * other stages on theirs. Final stays at least high (resolveRenderOptions).
 */
export async function renderProjectBoard(
  id: string,
  boardId: string,
  request: ProjectRenderRequest,
  deps: RenderDeps,
): Promise<ProjectRenderOutcome> {
  deps.signal?.throwIfAborted();
  const kind = request.kind ?? "draft";
  let found = await findBuiltBoard(id, boardId);
  if ("ok" in found) return found;

  if (request.quality !== undefined) {
    if (!SUNBURST_QUALITY_OPTIONS.includes(request.quality)) {
      throw new Error(`quality must be one of ${SUNBURST_QUALITY_OPTIONS.join(", ")}.`);
    }
    const saved = boardWithSavedOptions(found);
    const wanted = resolveRenderOptions(saved, kind, { quality: request.quality }).quality;
    if (wanted !== resolveRenderOptions(saved, kind).quality) {
      const stageDefault = resolveRenderOptions(null, kind).quality;
      await saveBoardState(id, boardId, { quality: wanted === stageDefault ? null : wanted });
      found = await findBuiltBoard(id, boardId);
      if ("ok" in found) return found;
      if (resolveRenderOptions(boardWithSavedOptions(found), kind).quality !== wanted) {
        throw new Error("The board's quality could not be saved, so nothing was rendered.");
      }
    }
  }

  const render = await renderBoardDraft(id, boardWithSavedOptions(found), found.state.instruction, {
    kind,
    ...(request.variant ? { variant: request.variant } : {}),
    ...(request.sourceRenderId ? { sourceRenderId: request.sourceRenderId } : {}),
    ...deps,
  });
  return { ok: true, render };
}

/**
 * Collects photos from the project's own Smartsheet for its rows, one bounded
 * slice per call (see SMARTSHEET_SYNC_ROWS_PER_CALL); the caller passes the
 * result's `remainingRowIds` back as `rowIds` until it comes back empty. A
 * project with no sheet has nothing to sync and reads no token.
 */
export async function syncProjectSmartsheetPhotos(
  id: string,
  options: { rowIds?: string[]; autoSelect?: boolean } = {},
): Promise<SmartsheetPhotoSyncResult | null> {
  const project = await getProject(id);
  if (!project) return null;
  if (!project.sheetId) {
    return { checkedRows: 0, syncedRows: 0, selectedRows: 0, ingestedPhotos: 0, remainingRowIds: [] };
  }
  return syncSmartsheetPhotosForProject({
    projectId: id,
    sheetId: project.sheetId,
    token: await smartsheetToken(),
    projectRowIds: project.rows.map((row) => row.rowId),
    ...(options.rowIds ? { targetRowIds: options.rowIds } : {}),
    autoSelect: options.autoSelect ?? true,
  });
}

export async function refreshProject(id: string): Promise<AutoboardProjectDetail | null> {
  const DB = await ensureProjectStorage();
  const existing = await DB.prepare("SELECT * FROM autoboard_projects WHERE id = ?").bind(id).first<ProjectRow>();
  if (!existing) return null;

  if (!existing.sheet_id) {
    throw new Error(
      `"${existing.name}" was built from a CSV or supplied rows, not a sheet, so there is nothing to re-read. ` +
        "Import or seed it again to take a new reading.",
    );
  }
  const filter = JSON.parse(existing.filter_json) as StoredProjectFilter;
  const { rows, source } = await readSheet(existing.sheet_id, filter);
  const { rowsJson, previewJson } = storableProjectJson(rows, previewBoards(rows));

  const updated: ProjectRow = {
    ...existing,
    source,
    rows_json: rowsJson,
    preview_json: previewJson,
    updated_at: Date.now(),
  };
  await DB.prepare(
    "UPDATE autoboard_projects SET source = ?, rows_json = ?, preview_json = ?, updated_at = ? WHERE id = ?",
  )
    .bind(updated.source, updated.rows_json, updated.preview_json, updated.updated_at, id)
    .run();
  return detailFor(updated);
}

export async function renameProject(id: string, name: string): Promise<boolean> {
  const DB = await ensureProjectStorage();
  const trimmed = name.trim();
  if (!trimmed) throw new Error("A project needs a name.");
  const result = await DB.prepare("UPDATE autoboard_projects SET name = ?, updated_at = ? WHERE id = ?")
    .bind(trimmed, Date.now(), id)
    .run();
  return Boolean(result.meta?.changes);
}
