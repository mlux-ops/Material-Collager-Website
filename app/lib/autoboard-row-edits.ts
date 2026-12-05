// Storage for a person's row edits: hand-added rows, removals and pins.
//
// Kept apart from the project row for the same reason board state is: the
// project's rows are a reading of the sheet, replaced wholesale by a refresh,
// and these are the reviewer's work. Keyed by (project, row, kind), so a row
// can be both pinned and later removed, and restoring it brings the pin back.
//
// The rules for what an edit means live in app/lib/autoboard/row-edits.ts
// (pure); this module only persists them.

import { env } from "cloudflare:workers";
import {
  emptyRowEdits,
  manualRow,
  validateCustomBoard,
  validatePin,
  validateRowOverride,
  type RemovedBoardSnapshot,
  type RowEdits,
  type RowOverride,
} from "./autoboard/row-edits.ts";
import type { CustomBoardDef, LibraryRow, SlotPin } from "./autoboard/types.ts";

type EditRow = {
  project_id: string;
  row_id: string;
  kind: string;
  payload_json: string;
  created_at: number;
};

type RuntimeEnv = { DB?: D1Database };

let schemaReady: Promise<D1Database> | null = null;

export function ensureRowEditStorage(): Promise<D1Database> {
  schemaReady ??= initRowEditStorage().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

async function initRowEditStorage(): Promise<D1Database> {
  const { DB } = env as unknown as RuntimeEnv;
  if (!DB) throw new Error("The review board is not configured on this deployment (no D1 binding `DB`).");
  await DB.prepare(`CREATE TABLE IF NOT EXISTS autoboard_row_edits (
    project_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, row_id, kind)
  )`).run();
  await DB.prepare(
    "CREATE INDEX IF NOT EXISTS autoboard_row_edits_project ON autoboard_row_edits (project_id, created_at)",
  ).run();
  return DB;
}

function parse<T>(json: string): T | null {
  try {
    return JSON.parse(json) as T;
  } catch {
    // One unreadable edit is not worth failing the whole project over; it is
    // skipped, and the row it described falls back to what the sheet says.
    return null;
  }
}

// Rows arrive ordered by created_at, so manual rows keep the order they were
// added in — the order applyRowEdits appends them in.
function fold(rows: EditRow[]): RowEdits {
  const edits = emptyRowEdits();
  for (const row of rows) {
    if (row.kind === "manual") {
      const parsed = parse<LibraryRow>(row.payload_json);
      if (parsed) edits.manual.push(parsed);
    } else if (row.kind === "excluded") {
      const parsed = parse<LibraryRow>(row.payload_json);
      if (parsed) edits.excluded.set(row.row_id, parsed);
    } else if (row.kind === "excluded_board") {
      // row_id holds the board id here, not a row id — the same table, keyed
      // more generally than its column name suggests, rather than a second
      // table for what is otherwise an identical shape (project, subject,
      // kind, payload, timestamp).
      const parsed = parse<RemovedBoardSnapshot>(row.payload_json);
      if (parsed) edits.excludedBoards.set(row.row_id, parsed);
    } else if (row.kind === "pin") {
      const parsed = parse<SlotPin>(row.payload_json);
      if (parsed) edits.pins.set(row.row_id, parsed);
    } else if (row.kind === "override") {
      const parsed = parse<RowOverride>(row.payload_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) edits.overrides!.set(row.row_id, parsed);
    } else if (row.kind === "board_title") {
      // Like excluded_board, row_id is the board id.
      const parsed = parse<{ title?: string }>(row.payload_json);
      const title = typeof parsed?.title === "string" ? parsed.title.trim() : "";
      if (title) edits.boardTitles!.set(row.row_id, title);
    } else if (row.kind === "custom_board") {
      // Validated on write (putCustomBoard) and again here, because the rules
      // can tighten after a declaration was stored. One that no longer passes
      // is skipped, like an unreadable edit, rather than failing every read of
      // the project; its rows fall back to the automatic boards.
      const declared = readCustomBoard(row.payload_json);
      if (declared) edits.customBoards!.set(declared.id, declared);
    }
    // Any other kind is skipped. A kind this build does not know is one a
    // newer build wrote, and ignoring it is what an older build does too.
  }
  return edits;
}

function readCustomBoard(json: string): CustomBoardDef | null {
  const parsed = parse<unknown>(json);
  if (!parsed) return null;
  try {
    return validateCustomBoard(parsed);
  } catch {
    return null;
  }
}

export async function listRowEdits(projectId: string): Promise<RowEdits> {
  const DB = await ensureRowEditStorage();
  const result = await DB.prepare("SELECT * FROM autoboard_row_edits WHERE project_id = ? ORDER BY created_at")
    .bind(projectId)
    .all<EditRow>();
  return fold(result.results);
}

// Every project's edits in one query, for the project list: a list of twenty
// projects should not cost twenty round trips to say how many boards each has.
export async function listAllRowEdits(): Promise<Map<string, RowEdits>> {
  const DB = await ensureRowEditStorage();
  const result = await DB.prepare("SELECT * FROM autoboard_row_edits ORDER BY created_at").all<EditRow>();
  const byProject = new Map<string, EditRow[]>();
  for (const row of result.results) {
    if (!byProject.has(row.project_id)) byProject.set(row.project_id, []);
    byProject.get(row.project_id)!.push(row);
  }
  return new Map([...byProject].map(([projectId, rows]) => [projectId, fold(rows)]));
}

async function put(projectId: string, rowId: string, kind: string, payload: unknown): Promise<void> {
  const DB = await ensureRowEditStorage();
  await DB.prepare(
    `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
  )
    .bind(projectId, rowId, kind, JSON.stringify(payload), Date.now())
    .run();
}

async function drop(projectId: string, rowId: string, kind: string): Promise<void> {
  const DB = await ensureRowEditStorage();
  await DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = ?")
    .bind(projectId, rowId, kind)
    .run();
}

export async function addManualRow(projectId: string, input: Record<string, unknown>): Promise<LibraryRow> {
  const row = manualRow(input);
  await put(projectId, row.rowId, "manual", row);
  return row;
}

// Removing stores the row as it was, so the Removed list can show it after a
// refresh has replaced the rows; restoring is forgetting the exclusion.
export async function setRowExcluded(projectId: string, rowId: string, snapshot: LibraryRow | null): Promise<void> {
  if (snapshot) await put(projectId, rowId, "excluded", snapshot);
  else await drop(projectId, rowId, "excluded");
}

// Removing a whole board, the board-level counterpart to setRowExcluded: the
// snapshot lets the Removed list name it and lets a restore bring back the
// exact board a person removed, whatever building the project now says.
export async function setBoardExcluded(projectId: string, boardId: string, snapshot: RemovedBoardSnapshot | null): Promise<void> {
  if (snapshot) await put(projectId, boardId, "excluded_board", snapshot);
  else await drop(projectId, boardId, "excluded_board");
}

export async function setBoardsExcludedBatch(projectId: string, snapshots: RemovedBoardSnapshot[]): Promise<void> {
  if (!snapshots.length) return;
  const DB = await ensureRowEditStorage();
  const now = Date.now();
  await DB.batch(
    snapshots.map((snapshot) =>
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'excluded_board', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(projectId, snapshot.id, JSON.stringify(snapshot), now),
    ),
  );
}

export async function restoreBoardsBatch(projectId: string, boardIds: string[]): Promise<void> {
  if (!boardIds.length) return;
  const DB = await ensureRowEditStorage();
  await DB.batch(
    boardIds.map((boardId) =>
      DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'excluded_board'").bind(
        projectId,
        boardId,
      ),
    ),
  );
}

export async function setRowPin(projectId: string, rowId: string, pin: unknown | null): Promise<SlotPin | null> {
  if (pin === null || pin === undefined || pin === "") {
    await drop(projectId, rowId, "pin");
    return null;
  }
  const valid = validatePin(pin);
  await put(projectId, rowId, "pin", valid);
  return valid;
}

export async function setRowOverride(
  projectId: string,
  rowId: string,
  override: unknown | null,
  existing?: RowOverride,
): Promise<RowOverride | null> {
  if (override === null || override === undefined) {
    await drop(projectId, rowId, "override");
    return null;
  }
  const valid = validateRowOverride(override);
  const merged = existing ? { ...existing, ...valid } : valid;
  if (!Object.keys(merged).length) {
    await drop(projectId, rowId, "override");
    return null;
  }
  await put(projectId, rowId, "override", merged);
  return merged;
}

export async function setBoardTitle(projectId: string, boardId: string, title: string | null): Promise<string | null> {
  const trimmed = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (!trimmed) {
    await drop(projectId, boardId, "board_title");
    return null;
  }
  await put(projectId, boardId, "board_title", { title: trimmed });
  return trimmed;
}

export async function putCustomBoard(projectId: string, input: unknown): Promise<CustomBoardDef> {
  const valid = validateCustomBoard(input);
  const DB = await ensureRowEditStorage();
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    DB.prepare(
      `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
       VALUES (?, ?, 'custom_board', ?, ?)
       ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
    ).bind(projectId, valid.id, JSON.stringify(valid), now),
    DB.prepare(
      "DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'excluded_board'",
    ).bind(projectId, valid.id),
  ];
  if (valid.title) {
    statements.push(
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'board_title', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(projectId, valid.id, JSON.stringify({ title: valid.title }), now),
    );
  }
  await DB.batch(statements);
  return valid;
}

export async function swapSlotPinBatch(
  projectId: string,
  clearRowIds: string[],
  winnerRowId: string,
  pin: SlotPin,
): Promise<void> {
  const validPin = validatePin(pin);
  const DB = await ensureRowEditStorage();
  const now = Date.now();
  const statements: D1PreparedStatement[] = clearRowIds.map((id) =>
    DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'pin'").bind(
      projectId,
      id,
    ),
  );
  statements.push(
    DB.prepare(
      `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
       VALUES (?, ?, 'pin', ?, ?)
       ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
    ).bind(projectId, winnerRowId, JSON.stringify(validPin), now),
  );
  // Also make sure a restored/swapped row is not excluded.
  statements.push(
    DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'excluded'").bind(
      projectId,
      winnerRowId,
    ),
  );
  await DB.batch(statements);
}

export async function moveRowBatch(
  projectId: string,
  rowId: string,
  mergedOverride: RowOverride | null,
  pin: SlotPin | null,
): Promise<void> {
  const DB = await ensureRowEditStorage();
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  if (mergedOverride && Object.keys(mergedOverride).length) {
    statements.push(
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'override', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(projectId, rowId, JSON.stringify(mergedOverride), now),
    );
  } else {
    statements.push(
      DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'override'").bind(
        projectId,
        rowId,
      ),
    );
  }
  if (pin) {
    const validPin = validatePin(pin);
    statements.push(
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'pin', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(projectId, rowId, JSON.stringify(validPin), now),
    );
  } else {
    statements.push(
      DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'pin'").bind(
        projectId,
        rowId,
      ),
    );
  }
  await DB.batch(statements);
}

export async function cloneBoardEditsBatch(params: {
  projectId: string;
  customBoard: CustomBoardDef;
  clonedRows: { row: LibraryRow; pin: SlotPin }[];
}): Promise<void> {
  const DB = await ensureRowEditStorage();
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    DB.prepare(
      `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
       VALUES (?, ?, 'custom_board', ?, ?)
       ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
    ).bind(params.projectId, params.customBoard.id, JSON.stringify(params.customBoard), now),
    DB.prepare(
      "DELETE FROM autoboard_row_edits WHERE project_id = ? AND row_id = ? AND kind = 'excluded_board'",
    ).bind(params.projectId, params.customBoard.id),
  ];
  if (params.customBoard.title) {
    statements.push(
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'board_title', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(params.projectId, params.customBoard.id, JSON.stringify({ title: params.customBoard.title }), now),
    );
  }
  params.clonedRows.forEach(({ row, pin }, index) => {
    const rowTime = now + index + 1;
    statements.push(
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'manual', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(params.projectId, row.rowId, JSON.stringify(row), rowTime),
    );
    statements.push(
      DB.prepare(
        `INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at)
         VALUES (?, ?, 'pin', ?, ?)
         ON CONFLICT(project_id, row_id, kind) DO UPDATE SET payload_json = excluded.payload_json`,
      ).bind(params.projectId, row.rowId, JSON.stringify(validatePin(pin)), rowTime),
    );
  });
  await DB.batch(statements);
}

export async function deleteProjectRowEdits(projectId: string): Promise<void> {
  const DB = await ensureRowEditStorage();
  await DB.prepare("DELETE FROM autoboard_row_edits WHERE project_id = ?").bind(projectId).run();
}
