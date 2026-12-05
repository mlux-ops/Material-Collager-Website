// Autoboard data ingestion — the half that needs no filesystem.
//
// CSV parsing, room-label normalization, row normalization and the Smartsheet
// reader all live here so the web review board can read a project sheet with
// the same code the CLI uses. The offline manifest reader stays in
// scripts/autoboard/lib/source.mjs, because it reads a path on disk.
//
// Precision rule (unchanged): trust the Unit Type / Room Type COLUMNS, never
// the sheet's row hierarchy, and report every ambiguous or unusable row as a
// gap instead of guessing.

import type { Gaps, LibraryRow } from "./types.ts";

export const SMARTSHEET_SHEET_ID = "8569278453206916";

// ---------------------------------------------------------------------------
// CSV parsing (RFC-4180 style: quoted fields, embedded commas/newlines, "").
// ---------------------------------------------------------------------------

export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const character = clean[i];
    if (inQuotes) {
      if (character === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
    } else if (character === '"') {
      inQuotes = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (character !== "\r") {
      field += character;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

export function csvObjects(text: string): Record<string, string>[] {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const headers = rows[0].map((header) => header.trim());
  return rows.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      record[header] = (cells[index] ?? "").trim();
    });
    return record;
  });
}

// ---------------------------------------------------------------------------
// Room label normalization. The library uses inconsistent labels for the same
// room ("Bath 2" vs "Bathroom 2", "Primary Bath" vs "Primary Bathroom").
// Aliases merge labels that are demonstrably the same room in this dataset.
// ---------------------------------------------------------------------------

// The room rules as they stood before the wider aliases below, frozen. A label
// that ALREADY had room boards under them keeps exactly the label they gave it,
// because a board's id is minted from its room label (boardIdFor) and a
// project's stored state is keyed by that id: review notes, board titles,
// removed-board entries and paid renders. A label that read "Powder" before
// and "Powder Room" now would orphan all of that on the next sheet refresh.
const ESTABLISHED_ROOM_ALIASES = new Map([
  ["kitchen pendant", "Kitchen"], // pendant lights tagged as their own "room"
  ["primary bathroom", "Primary Bath"],
  ["secondary bathroom", "Secondary Bath"], // 651 Belmont's picklist; a bathroom the bath rule must see
]);

function establishedRoomLabel(clean: string): string {
  const alias = ESTABLISHED_ROOM_ALIASES.get(clean.toLowerCase());
  if (alias) return alias;
  return clean.replace(/^bathroom\b/i, "Bath");
}

// Whether the frozen rules gave this label room boards: boardTypesForRoom's
// room match as it stood then. Deliberately NOT boardTypesForRoom itself —
// that match has since widened, and this one must not, because it decides
// which labels are already some project's board ids.
function hadEstablishedRoomBoards(label: string): boolean {
  const lower = label.toLowerCase();
  return /^kitchen$/.test(lower) || /^(bath\b|primary bath|secondary bath|powder)/.test(lower);
}

// The wider aliases and rewrites, applied only to a label the frozen rules
// gave NO room board, so nothing stored is keyed to it. Entries whose label
// already had boards ("powder", "primary bath 1", ...) are therefore never
// reached; normalizeRoomLabel returns the established label first.
//
// Some of these merge into a room that already has boards: "Master Bath" rows
// join "Primary Bath", "Half Bath" rows join "Powder Room", "Kitchen Island"
// rows join "Kitchen". That changes the existing room's board contents, and is
// the point — they are the same room under another name, and until now those
// rows reached no room board at all. The board id stays the same, but the
// merged rows compete for its slots: they fill empty slots and can win an
// unpinned slot over the room's own row, so a sheet that already mixed the two
// names sees that board's selectionHash change, and its renders go stale, on
// the first refresh. A pinned slot keeps its row.
const ROOM_ALIASES = new Map([
  ["kitchen pendant", "Kitchen"], // pendant lights tagged as their own "room"
  ["kitchen island", "Kitchen"],
  ["main kitchen", "Kitchen"],
  ["chef kitchen", "Kitchen"],
  ["chef's kitchen", "Kitchen"],
  ["primary bath", "Primary Bath"],
  ["primary bathroom", "Primary Bath"],
  ["master bath", "Primary Bath"],
  ["master bathroom", "Primary Bath"],
  ["primary bath 1", "Primary Bath"],
  ["primary bathroom 1", "Primary Bath"],
  ["secondary bathroom", "Secondary Bath"], // 651 Belmont's picklist; a bathroom the bath rule must see
  ["half bath", "Powder Room"],
  ["half bathroom", "Powder Room"],
  ["powder", "Powder Room"],
  ["powder room", "Powder Room"],
  ["powder bath", "Powder Room"],
  ["powder bathroom", "Powder Room"],
]);

export function normalizeRoomLabel(label: unknown): string {
  const clean = String(label ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  // A label that already had room boards keeps its established label, so its
  // board ids never move (see ESTABLISHED_ROOM_ALIASES).
  const established = establishedRoomLabel(clean);
  if (hadEstablishedRoomBoards(established)) return established;
  // Otherwise the established rules left it as `clean`, with no board of its
  // own; the wider rules may now give it one.
  const rewritten = clean.replace(/\b(bath(?:room)?)\s*#\s*(\d+)/gi, "$1 $2");
  const alias = ROOM_ALIASES.get(rewritten.toLowerCase());
  if (alias) return alias;
  if (/^bathroom\b/i.test(rewritten)) return rewritten.replace(/^bathroom\b/i, "Bath");
  if (/\bbathroom$/i.test(rewritten)) return rewritten.replace(/\bbathroom$/i, "Bath");
  return rewritten;
}

export function roomKey(unitType: unknown, roomLabel: unknown): string {
  return `${String(unitType).trim().toLowerCase()}::${normalizeRoomLabel(roomLabel).toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Normalized row shape shared by both sources.
// ---------------------------------------------------------------------------

// A project definition marks each row `preferred`, `alternative` or `pending`
// (see scripts/autoboard/projects/). Only `alternative` changes behaviour: it
// means "a substitute for another row", never an additional material, so
// match.ts keeps it out of automatic slot assignment. Anything else, including
// a blank from a source that has no such column, is treated as a normal row.
function normalizedStatus(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

type RawRow = Record<string, unknown>;

export function normalizedRow(raw: RawRow): LibraryRow {
  return {
    rowId: String(raw.rowId ?? "").trim(),
    status: normalizedStatus(raw.status),
    unitType: String(raw.unitType ?? "").replace(/\s+/g, " ").trim(),
    roomLabel: normalizeRoomLabel(raw.roomType),
    roomOriginal: String(raw.roomType ?? "").replace(/\s+/g, " ").trim(),
    costCode: String(raw.costCode ?? "").replace(/\s+/g, " ").trim(),
    itemName: String(raw.itemName ?? "").replace(/\s+/g, " ").trim(),
    sku: String(raw.sku ?? "").trim(),
    qty: Number.parseFloat(String(raw.qty ?? "")) || 1,
    reference: String(raw.reference ?? "").trim(),
  };
}

export function collectRows(rawRows: RawRow[], gaps: Gaps): LibraryRow[] {
  const rows: LibraryRow[] = [];
  for (const raw of rawRows) {
    const row = normalizedRow(raw);
    if (!row.itemName) continue; // parent/blank rows carry no item
    if (!row.unitType) {
      gaps.blankUnitRows.push({ rowId: row.rowId, itemName: row.itemName, sku: row.sku });
      continue;
    }
    if (!row.roomLabel) {
      gaps.blankRoomRows.push({ rowId: row.rowId, itemName: row.itemName, sku: row.sku });
      continue;
    }
    rows.push(row);
  }
  return rows;
}

export function emptyGaps(): Gaps {
  return {
    blankUnitRows: [],
    blankRoomRows: [],
    ignoredRows: [],
    substituteCandidates: [],
    unmappedItems: [],
    imagelessItems: [],
    skippedRooms: [],
    slotConflicts: [],
    unfilledSlots: [],
    skippedBoards: [],
    lowResolutionReferences: [],
    mergedBoards: [],
  };
}

// ---------------------------------------------------------------------------
// Live source: Smartsheet REST API. Columns are resolved BY TITLE; if a
// required title cannot be found the loader fails loudly and lists the
// sheet's actual column titles so the alternates table below can be fixed.
//
// One exception: the item name falls back to the sheet's PRIMARY column. In
// Smartsheet the primary column is, by convention, the row's name, and a sheet
// that keeps it under the default title "Primary Column" (651 Belmont does) has
// no title for the table below to match.
// ---------------------------------------------------------------------------

const COLUMN_TITLE_ALTERNATES: Record<string, string[]> = {
  unitType: ["unit type", "unit"],
  roomType: ["room type", "room"],
  costCode: ["cost code", "cost codes"],
  itemName: ["product name", "item name", "item", "product", "description"],
  sku: ["sku", "model", "model number", "model #"],
  qty: ["qty", "quantity"],
  reference: ["reference", "reference url", "link", "url"],
  // A checkbox the sheet's owner ticks on rows no automation should read:
  // archived sections, superseded picks. Honoured by exclusion, never by
  // guessing at why it was ticked.
  agentIgnore: ["agent ignore"],
};

const REQUIRED_COLUMNS = ["unitType", "roomType", "costCode", "itemName", "sku"];

// The parts of Smartsheet's column object this code reads. `type`, `options`
// and the system/formula markers are what the row form (sheet-write.ts) needs
// to render a field per column; the reader itself only uses id, title and
// primary.
export type SheetColumn = {
  id: number | string;
  title: string;
  primary?: boolean;
  type?: string;
  options?: string[];
  systemColumnType?: string;
  formula?: string;
  hidden?: boolean;
  validation?: boolean;
};

export type SheetCellImage = {
  id: string;
  width?: number;
  height?: number;
  altText?: string;
};

export type SheetCell = {
  columnId: number | string;
  displayValue?: string;
  value?: string | number | boolean;
  image?: SheetCellImage;
};

export type SheetAttachment = {
  id: number | string;
  name?: string;
  attachmentType?: string;
  mimeType?: string;
};

// rowNumber and parentId are what filing a new row needs (sheet-write.ts); the
// reader trusts the Unit Type / Room Type columns and never looks at either.
export type SheetRow = {
  id: number | string;
  rowNumber?: number;
  parentId?: number | string;
  cells?: SheetCell[];
  attachments?: SheetAttachment[];
};

export type SheetResponse = {
  columns?: SheetColumn[];
  rows?: SheetRow[];
  version?: number | string;
};

export type SmartsheetRowImageRef = {
  rowId: string;
  cellImageIds: string[];
  directUrls: string[];
  attachmentIds: string[];
};

/**
 * Inspects a fetched Smartsheet response and collects embedded cell image IDs
 * (`cell.image.id`), direct `https://` URLs inside Image columns, and image row
 * attachments (`row.attachments`), ordered so primary `Image` columns win first.
 */
export function extractSmartsheetRowImageRefs(
  sheet: SheetResponse,
  targetRowIds?: Iterable<string>,
): SmartsheetRowImageRef[] {
  const wanted = targetRowIds ? new Set([...targetRowIds].map((id) => String(id).trim()).filter(Boolean)) : null;
  const colRank = new Map<string, number>();
  const isImageCol = new Set<string>();
  for (const col of sheet.columns ?? []) {
    const key = String(col.id);
    const lower = String(col.title ?? "").trim().toLowerCase();
    if (lower === "image" || lower === "photo" || lower === "product image") {
      colRank.set(key, 0);
      isImageCol.add(key);
    } else if (/\b(?:image|photo|picture|thumbnail)\b/.test(lower)) {
      colRank.set(key, 1);
      isImageCol.add(key);
    } else {
      colRank.set(key, 2);
    }
  }

  const results: SmartsheetRowImageRef[] = [];
  for (const row of sheet.rows ?? []) {
    const rowId = String(row.id ?? "").trim();
    if (!rowId) continue;
    if (wanted && !wanted.has(rowId)) continue;

    const sortedCells = [...(row.cells ?? [])].sort(
      (a, b) => (colRank.get(String(a.columnId)) ?? 2) - (colRank.get(String(b.columnId)) ?? 2),
    );

    const cellImageIds: string[] = [];
    const directUrls: string[] = [];
    for (const cell of sortedCells) {
      const imgId = cell.image?.id ? String(cell.image.id).trim() : "";
      if (imgId && !cellImageIds.includes(imgId)) {
        cellImageIds.push(imgId);
      }
      if (isImageCol.has(String(cell.columnId))) {
        const text = String(cell.displayValue ?? cell.value ?? "").trim();
        if (/^https:\/\/\S+$/i.test(text) && !/\.pdf(?:$|[?#])/i.test(text) && !directUrls.includes(text)) {
          directUrls.push(text);
        }
      }
    }

    const attachmentIds: string[] = [];
    for (const att of row.attachments ?? []) {
      const attId = att.id !== undefined && att.id !== null ? String(att.id).trim() : "";
      if (!attId) continue;
      if (att.attachmentType && att.attachmentType !== "FILE") continue;
      const mime = String(att.mimeType ?? "").toLowerCase();
      const name = String(att.name ?? "").toLowerCase();
      if (
        /^image\/(?:jpeg|jpg|png|webp)$/.test(mime) ||
        /\.(?:jpe?g|png|webp)$/.test(name)
      ) {
        if (!attachmentIds.includes(attId)) attachmentIds.push(attId);
      }
    }

    if (cellImageIds.length || directUrls.length || attachmentIds.length) {
      results.push({ rowId, cellImageIds, directUrls, attachmentIds });
    }
  }
  return results;
}

export function resolveColumnIds(columns: SheetColumn[]): Record<string, number | string> {
  const byTitle = new Map(columns.map((column) => [String(column.title).trim().toLowerCase(), column.id]));
  const resolved: Record<string, number | string> = {};
  for (const [field, alternates] of Object.entries(COLUMN_TITLE_ALTERNATES)) {
    for (const title of alternates) {
      if (byTitle.has(title)) {
        resolved[field] = byTitle.get(title)!;
        break;
      }
    }
  }
  if (!("itemName" in resolved)) {
    const primary = columns.find((column) => column.primary === true);
    if (primary) resolved.itemName = primary.id;
  }
  const missing = REQUIRED_COLUMNS.filter((field) => !(field in resolved));
  if (missing.length) {
    const actual = columns.map((column) => `"${column.title}"`).join(", ");
    // The pointer below names source.mjs deliberately: it is the message this
    // has always printed, and COLUMN_TITLE_ALTERNATES moving here does not make
    // an operator's saved runbook wrong overnight. It is re-exported from that
    // path, so the file the message names still leads here.
    throw new Error(
      `Smartsheet columns for [${missing.join(", ")}] were not found by title. ` +
        `The sheet's columns are: ${actual}. Update COLUMN_TITLE_ALTERNATES in scripts/autoboard/lib/source.mjs.`,
    );
  }
  return resolved;
}

export type SmartsheetOptions = {
  token: string;
  sheetId?: string;
  fetchImpl?: typeof fetch;
};

export async function loadSmartsheetRows({
  token,
  sheetId = SMARTSHEET_SHEET_ID,
  fetchImpl = fetch,
}: SmartsheetOptions): Promise<{ rows: LibraryRow[]; gaps: Gaps; source: string }> {
  if (!token) {
    throw new Error(
      "Set SMARTSHEET_ACCESS_TOKEN to read the live sheet, or pass --offline to use build_manifest_v2.csv.",
    );
  }
  const response = await fetchImpl(
    `https://api.smartsheet.com/2.0/sheets/${encodeURIComponent(sheetId)}?pageSize=10000`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Smartsheet request failed with HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  const sheet = (await response.json()) as SheetResponse;
  const columnIds = resolveColumnIds(sheet.columns ?? []);
  const gaps = emptyGaps();
  const rawRows: Record<string, unknown>[] = [];
  for (const row of sheet.rows ?? []) {
    const cells = new Map((row.cells ?? []).map((cell) => [cell.columnId, cell]));
    const valueOf = (field: string): string | number | boolean => {
      const cell = cells.get(columnIds[field]);
      if (!cell) return "";
      return cell.displayValue ?? cell.value ?? "";
    };
    // A checkbox cell arrives as boolean true, or as the string "true" through
    // displayValue on some exports; anything else is unticked.
    const ignoreValue = columnIds.agentIgnore ? valueOf("agentIgnore") : "";
    if (ignoreValue === true || String(ignoreValue).toLowerCase() === "true") {
      gaps.ignoredRows?.push({ rowId: String(row.id), itemName: String(valueOf("itemName")), sku: String(valueOf("sku")) });
      continue;
    }
    rawRows.push({
      rowId: row.id,
      unitType: valueOf("unitType"),
      roomType: valueOf("roomType"),
      costCode: valueOf("costCode"),
      itemName: valueOf("itemName"),
      sku: valueOf("sku"),
      qty: columnIds.qty ? valueOf("qty") : "",
      reference: columnIds.reference ? valueOf("reference") : "",
    });
  }
  const rows = collectRows(rawRows, gaps);
  return { rows, gaps, source: `smartsheet:${sheetId} (version ${sheet.version ?? "unknown"})` };
}

// ---------------------------------------------------------------------------
// Interactive column mapping & CSV ingestion for web Review Boards.
// Keeps CLI resolveColumnIds / loadSmartsheetRows untouched above while letting
// web imports auto-detect broader real-world column aliases, accept explicit
// user column overrides, and parse uploaded/pasted CSV schedules identically.
//
// Two rules hold throughout:
// - Every row, from a sheet or a CSV, reaches a board through collectRows ->
//   normalizedRow, the same path loadSmartsheetRows uses. Nothing here builds a
//   LibraryRow by hand.
// - A sheet the CLI reader can already read is read EXACTLY as the CLI reads it:
//   when resolveColumnIds resolves the sheet's columns, that mapping is the
//   detected one (no status column, the same AGENT IGNORE test), so a project
//   read through inspectSmartsheet holds the rows loadSmartsheetRows would
//   return. The broader aliases below only fill in for a sheet the CLI reader
//   would refuse, and an explicit columnMap from the person always wins.
// ---------------------------------------------------------------------------

const SMARTSHEET_API = "https://api.smartsheet.com/2.0";

export const COLUMN_FIELDS = [
  "unitType",
  "roomType",
  "itemName",
  "costCode",
  "sku",
  "qty",
  "reference",
  "status",
  "agentIgnore",
] as const;

export type ColumnField = (typeof COLUMN_FIELDS)[number];

export type ColumnMap = Partial<Record<ColumnField, string>>;

export const DEFAULT_SINGLE_UNIT_LABEL = "Residence";

export const WEB_REQUIRED_COLUMN_FIELDS: readonly ColumnField[] = ["roomType", "itemName"];

export const COLUMN_FIELD_LABELS: Record<ColumnField, { label: string; required: boolean }> = {
  unitType: { label: "Unit Type", required: false },
  roomType: { label: "Room", required: true },
  itemName: { label: "Item Name", required: true },
  costCode: { label: "Cost Code", required: false },
  sku: { label: "SKU / Model", required: false },
  qty: { label: "Qty", required: false },
  reference: { label: "Reference URL", required: false },
  status: { label: "Status", required: false },
  agentIgnore: { label: "Ignore Flag", required: false },
};

const FLEXIBLE_COLUMN_ALTERNATES: Record<ColumnField, string[]> = {
  unitType: [
    "unit type",
    "unit",
    "unit / plan",
    "floorplan",
    "floor plan",
    "plan",
    "plan type",
    "residence",
    "typology",
    "building / unit",
  ],
  roomType: [
    "room type",
    "room",
    "space",
    "area",
    "location",
    "room / space",
    "room name",
    "zone",
  ],
  itemName: [
    "product name",
    "item name",
    "finish name",
    "finish / item name",
    "finish / specification",
    "material / finish",
    "item description",
    "item",
    "product",
    "description",
    "material",
    "finish",
    "selection",
    "fixture",
    "specification",
    "spec item",
    "name",
  ],
  costCode: [
    "cost code",
    "cost codes",
    "csi",
    "csi code",
    "csi division",
    "division",
    "spec code",
    "category code",
  ],
  sku: [
    "sku",
    "model",
    "model number",
    "model #",
    "product code",
    "part number",
    "part #",
    "catalog #",
    "catalog number",
    "item #",
    "finish tag",
    "spec tag",
    "tag",
  ],
  qty: ["qty", "quantity", "proposed qty", "count", "amount"],
  reference: [
    "reference",
    "reference url",
    "link",
    "url",
    "product url",
    "product link",
    "spec link",
    "cutsheet",
    "cut sheet",
    "cut sheet link",
    "website",
    "source url",
  ],
  status: ["status", "selection status", "tier", "choice", "state", "approval"],
  agentIgnore: ["agent ignore", "ignore", "exclude", "skip", "archived"],
};

export type DetectedColumnOption = {
  key: string;
  title: string;
  primary?: boolean;
  /** A column the sheet hides. Still readable — the CLI reader reads it too. */
  hidden?: boolean;
  sampleValues: string[];
};

export type TabularInspection = {
  columns: DetectedColumnOption[];
  sampleRows: Record<string, string>[];
  detectedMap: ColumnMap;
  effectiveMap: ColumnMap;
  missingRequired: ColumnField[];
  rows: LibraryRow[];
  gaps: Gaps;
  source: string;
};

// What the mapping dialog shows of a column's contents: a few values, each cut
// short. Only a preview — the rows themselves are read whole.
const MAX_SAMPLE_ROWS = 4;
const MAX_SAMPLES_PER_COLUMN = 3;
const MAX_SAMPLE_CHARS = 120;

function sampleText(text: string): string {
  return text.length > MAX_SAMPLE_CHARS ? `${text.slice(0, MAX_SAMPLE_CHARS - 1)}…` : text;
}

export function validateColumnMap(value: unknown): ColumnMap | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("columnMap must be an object mapping column fields to column keys.");
  }
  const allowed = new Set<string>(COLUMN_FIELDS);
  const result: ColumnMap = {};
  for (const [field, rawTarget] of Object.entries(value as Record<string, unknown>)) {
    if (!allowed.has(field)) continue;
    if (rawTarget === null || rawTarget === undefined) continue;
    const target = String(rawTarget).trim();
    result[field as ColumnField] = target;
  }
  return Object.keys(result).length ? result : undefined;
}

const UOM_SAMPLE_PATTERN =
  /^(?:ea|each|pc|pcs|piece|pieces|sf|sq\.?\s*ft\.?|sqft|lf|lin\.?\s*ft\.?|set|sets|pair|pairs|pair-kit|kit|kits|lot|ls|lump\s*sum|allow|allowance|box|boxes|ctn|roll|rolls|sheet|sheets|hr|hrs|day|days|gal|lb|lbs)$/i;

function looksLikeUnitOfMeasure(sampleValues?: string[]): boolean {
  const nonEmpty = (sampleValues ?? []).map((v) => v.trim()).filter(Boolean);
  if (!nonEmpty.length) return false;
  const uomCount = nonEmpty.filter((v) => UOM_SAMPLE_PATTERN.test(v)).length;
  return uomCount >= Math.ceil(nonEmpty.length / 2);
}

export function autoDetectColumnMap(
  columns: { key: string; title: string; primary?: boolean; sampleValues?: string[] }[],
): ColumnMap {
  const normalizedColumns = columns.map((column) => ({
    key: column.key,
    lowerTitle: String(column.title ?? "").replace(/\s+/g, " ").trim().toLowerCase(),
    primary: column.primary === true,
    sampleValues: column.sampleValues,
  }));
  const usedKeys = new Set<string>();
  const detected: ColumnMap = {};

  for (const field of COLUMN_FIELDS) {
    const alternates = FLEXIBLE_COLUMN_ALTERNATES[field];
    for (const candidateTitle of alternates) {
      const match = normalizedColumns.find((col) => {
        if (usedKeys.has(col.key) || col.lowerTitle !== candidateTitle) return false;
        // Single-family finish schedules often have a "Unit" column right next to
        // "Qty" storing units of measure (each, sf, lf, set, pair-kit). Do not
        // mistake a UOM column for a residential Unit Type column.
        if (field === "unitType" && candidateTitle === "unit" && looksLikeUnitOfMeasure(col.sampleValues)) {
          return false;
        }
        return true;
      });
      if (match) {
        detected[field] = match.key;
        usedKeys.add(match.key);
        break;
      }
    }
  }

  if (!detected.itemName) {
    const primary = normalizedColumns.find((col) => col.primary && !usedKeys.has(col.key));
    if (primary) {
      detected.itemName = primary.key;
      usedKeys.add(primary.key);
    }
  }

  return detected;
}

// The CLI reader's own mapping (resolveColumnIds), when it can read the sheet
// at all; null when it would refuse it.
function cliColumnMap(columns: SheetColumn[]): ColumnMap | null {
  let resolved: Record<string, number | string>;
  try {
    resolved = resolveColumnIds(columns);
  } catch {
    return null;
  }
  const map: ColumnMap = {};
  for (const field of COLUMN_FIELDS) {
    if (field in resolved) map[field] = String(resolved[field]);
  }
  return map;
}

function resolveEffectiveMap(
  columns: { key: string; title: string; primary?: boolean }[],
  detected: ColumnMap,
  override?: ColumnMap,
): { effectiveMap: ColumnMap; missingRequired: ColumnField[] } {
  const byKey = new Map(columns.map((col) => [col.key, col.key]));
  const byLowerTitle = new Map(
    columns.map((col) => [col.title.replace(/\s+/g, " ").trim().toLowerCase(), col.key]),
  );

  const effectiveMap: ColumnMap = { ...detected };
  if (override) {
    for (const field of COLUMN_FIELDS) {
      if (!(field in override)) continue;
      const requested = override[field] ?? "";
      if (!requested) {
        delete effectiveMap[field];
        continue;
      }
      const resolvedKey =
        byKey.get(requested) ?? byLowerTitle.get(requested.replace(/\s+/g, " ").trim().toLowerCase());
      if (resolvedKey) {
        effectiveMap[field] = resolvedKey;
      } else {
        delete effectiveMap[field];
      }
    }
  }

  const missingRequired = WEB_REQUIRED_COLUMN_FIELDS.filter((field) => !effectiveMap[field]);
  return { effectiveMap, missingRequired };
}

// The CLI reader's AGENT IGNORE test: a ticked checkbox arrives as boolean
// true, or as the string "true" through displayValue on some exports.
function isTickedCheckbox(value: unknown): boolean {
  return value === true || String(value).toLowerCase() === "true";
}

// A broader test for an ignore column the person mapped or the flexible aliases
// found, where a text column may say yes/x/1 instead.
function isIgnoredFlag(value: unknown): boolean {
  if (value === true) return true;
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "y" || normalized === "x";
}

export async function inspectSmartsheet({
  token,
  sheetId = SMARTSHEET_SHEET_ID,
  columnMap,
  fetchImpl = fetch,
}: SmartsheetOptions & { columnMap?: ColumnMap }): Promise<TabularInspection> {
  if (!token) {
    throw new Error(
      "Set SMARTSHEET_ACCESS_TOKEN to read a live Smartsheet, or switch to CSV Upload / Paste.",
    );
  }
  const response = await fetchImpl(`${SMARTSHEET_API}/sheets/${encodeURIComponent(sheetId)}?pageSize=10000`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Smartsheet request failed with HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  const sheet = (await response.json()) as SheetResponse;
  return inspectSheetResponse(sheet, { sheetId, columnMap });
}

// The pure half of inspectSmartsheet: a fetched sheet in, its columns, the
// detected and effective mapping, and the rows out.
export function inspectSheetResponse(
  sheet: SheetResponse,
  { sheetId = SMARTSHEET_SHEET_ID, columnMap }: { sheetId?: string; columnMap?: ColumnMap } = {},
): TabularInspection {
  // Every column, hidden ones included: the CLI reader resolves titles across
  // all of them, and a hidden Unit Type column is still the Unit Type column.
  const rawColumns = sheet.columns ?? [];
  const sheetRows = sheet.rows ?? [];

  const columnDefs = rawColumns.map((col) => ({
    key: String(col.id),
    title: String(col.title ?? "").trim() || `Column ${col.id}`,
    primary: col.primary === true,
    ...(col.hidden ? { hidden: true } : {}),
  }));

  const sampleRows: Record<string, string>[] = [];
  const samplesByKey = new Map<string, string[]>();
  for (const row of sheetRows) {
    const cells = new Map((row.cells ?? []).map((cell) => [String(cell.columnId), cell]));
    const record: Record<string, string> = {};
    let nonEmpty = false;
    for (const col of columnDefs) {
      const cell = cells.get(col.key);
      const text = sampleText(String(cell?.displayValue ?? cell?.value ?? "").replace(/\s+/g, " ").trim());
      record[col.key] = text;
      if (text) {
        nonEmpty = true;
        const list = samplesByKey.get(col.key) ?? [];
        if (list.length < MAX_SAMPLES_PER_COLUMN && !list.includes(text)) {
          list.push(text);
          samplesByKey.set(col.key, list);
        }
      }
    }
    if (nonEmpty && sampleRows.length < MAX_SAMPLE_ROWS) sampleRows.push(record);
    if (
      sampleRows.length >= MAX_SAMPLE_ROWS &&
      columnDefs.every((col) => (samplesByKey.get(col.key)?.length ?? 0) >= MAX_SAMPLES_PER_COLUMN)
    ) {
      break;
    }
  }

  const columns: DetectedColumnOption[] = columnDefs.map((col) => ({
    ...col,
    sampleValues: samplesByKey.get(col.key) ?? [],
  }));

  const cliMap = cliColumnMap(rawColumns);
  const detectedMap = cliMap ?? autoDetectColumnMap(columns);
  const { effectiveMap, missingRequired } = resolveEffectiveMap(columnDefs, detectedMap, columnMap);
  const gaps = emptyGaps();
  const source = `smartsheet:${sheetId} (version ${sheet.version ?? "unknown"})`;

  if (missingRequired.length) {
    return { columns, sampleRows, detectedMap, effectiveMap, missingRequired, rows: [], gaps, source };
  }

  // The CLI reader's ignore test when the ignore column is the one it would
  // have used; the broader one for any other.
  const ignored =
    cliMap && effectiveMap.agentIgnore !== undefined && effectiveMap.agentIgnore === cliMap.agentIgnore
      ? isTickedCheckbox
      : isIgnoredFlag;
  const rawRows: Record<string, unknown>[] = [];
  for (const row of sheetRows) {
    const cells = new Map((row.cells ?? []).map((cell) => [String(cell.columnId), cell]));
    const valueOf = (field: ColumnField): string | number | boolean => {
      const key = effectiveMap[field];
      if (!key) return "";
      const cell = cells.get(key);
      if (!cell) return "";
      return cell.displayValue ?? cell.value ?? "";
    };
    if (effectiveMap.agentIgnore && ignored(valueOf("agentIgnore"))) {
      gaps.ignoredRows?.push({
        rowId: String(row.id),
        itemName: String(valueOf("itemName")),
        sku: String(valueOf("sku")),
      });
      continue;
    }
    rawRows.push({
      rowId: row.id,
      status: effectiveMap.status ? valueOf("status") : "",
      unitType: effectiveMap.unitType ? valueOf("unitType") : DEFAULT_SINGLE_UNIT_LABEL,
      roomType: valueOf("roomType"),
      costCode: effectiveMap.costCode ? valueOf("costCode") : "",
      itemName: valueOf("itemName"),
      sku: effectiveMap.sku ? valueOf("sku") : "",
      qty: effectiveMap.qty ? valueOf("qty") : "",
      reference: effectiveMap.reference ? valueOf("reference") : "",
    });
  }

  const rows = collectRows(rawRows, gaps);
  return { columns, sampleRows, detectedMap, effectiveMap, missingRequired, rows, gaps, source };
}

// Bounds on an uploaded or pasted CSV. A CSV is untrusted input parsed inside a
// Worker, so it is refused at the first bound it crosses, before the work it
// would cost: the text by size up front, then rows, columns and cell length
// while parsing. The row bound is the page the sheet reader asks Smartsheet for
// (pageSize=10000), and the column and cell bounds are Smartsheet's own sheet
// limits (400 columns, 4,000 characters a cell), so a CSV exported from a sheet
// the reader can read always fits.
export const MAX_CSV_CHARS = 5 * 1024 * 1024;
export const MAX_CSV_ROWS = 10_000;
export const MAX_CSV_COLUMNS = 400;
export const MAX_CSV_CELL_CHARS = 4_000;

// parseCsv's grammar exactly (quoted fields, embedded commas/newlines, "",
// a leading BOM, blank rows dropped), stopping at the first bound crossed
// instead of materializing the whole file first. `maxRows` counts data rows,
// not the header.
export function parseCsvLimited(
  text: string,
  limits: { maxRows: number; maxColumns: number; maxCellChars: number } = {
    maxRows: MAX_CSV_ROWS,
    maxColumns: MAX_CSV_COLUMNS,
    maxCellChars: MAX_CSV_CELL_CHARS,
  },
): string[][] {
  const clean = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const pushField = () => {
    if (row.length >= limits.maxColumns) {
      throw new Error(`CSV has more than ${limits.maxColumns} columns. Export only the schedule's columns.`);
    }
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    if (row.some((cell) => cell.trim() !== "")) {
      if (rows.length >= limits.maxRows + 1) {
        throw new Error(`CSV has more than ${limits.maxRows} rows. Export a smaller schedule slice.`);
      }
      rows.push(row);
    }
    row = [];
  };
  const append = (character: string) => {
    if (field.length >= limits.maxCellChars) {
      throw new Error(`A CSV cell is longer than ${limits.maxCellChars} characters.`);
    }
    field += character;
  };
  for (let i = 0; i < clean.length; i++) {
    const character = clean[i];
    if (inQuotes) {
      if (character === '"') {
        if (clean[i + 1] === '"') {
          append('"');
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        append(character);
      }
    } else if (character === '"') {
      inQuotes = true;
    } else if (character === ",") {
      pushField();
    } else if (character === "\n") {
      pushField();
      pushRow();
    } else if (character !== "\r") {
      append(character);
    }
  }
  if (field.length || row.length) {
    pushField();
    pushRow();
  }
  return rows;
}

// A CSV may carry its own row ids (a "Row ID" / "ID" column). They are kept
// when they are plain identifiers, so re-importing the same file keeps notes
// and pins attached; anything else falls back to a positional id. Never one
// that reads as a hand-added row (MANUAL_ROW_PREFIX in row-edits.ts, which
// imports this module, so the prefix is spelled out here).
const CSV_ROW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function csvRowId(explicit: string, position: number, used: Set<string>): string {
  const base = CSV_ROW_ID_PATTERN.test(explicit) && !/^manual-/i.test(explicit) ? explicit : `csv-${position}`;
  let rowId = base;
  for (let suffix = 2; used.has(rowId); suffix++) rowId = `${base}-${suffix}`;
  used.add(rowId);
  return rowId;
}

export function inspectCsv({
  csvText,
  fileName,
  columnMap,
}: {
  csvText: string;
  fileName?: string;
  columnMap?: ColumnMap;
}): TabularInspection {
  if (!csvText || !csvText.trim()) {
    throw new Error("Upload a CSV file or paste CSV rows first.");
  }
  if (csvText.length > MAX_CSV_CHARS) {
    throw new Error("CSV input must be 5 MB or smaller. Narrow the export and try again.");
  }
  const matrix = parseCsvLimited(csvText);
  if (matrix.length < 2) {
    throw new Error("CSV needs a header row and at least one data row.");
  }

  const rawHeaders = matrix[0];
  const seenKeys = new Map<string, number>();
  const columnDefs = rawHeaders.map((rawHeader, index) => {
    const base = rawHeader.replace(/\s+/g, " ").trim() || `Column ${index + 1}`;
    const count = (seenKeys.get(base) ?? 0) + 1;
    seenKeys.set(base, count);
    const key = count === 1 ? base : `${base} (${count})`;
    return { key, title: key, primary: false };
  });

  const dataRows = matrix.slice(1);
  const sampleRows: Record<string, string>[] = [];
  const samplesByKey = new Map<string, string[]>();
  const rowIdColIndex = columnDefs.findIndex((col) =>
    ["row id", "rowid", "row_id", "id"].includes(col.title.toLowerCase()),
  );

  for (const cells of dataRows) {
    if (sampleRows.length >= MAX_SAMPLE_ROWS) break;
    const record: Record<string, string> = {};
    let nonEmpty = false;
    columnDefs.forEach((col, index) => {
      const text = sampleText(String(cells[index] ?? "").replace(/\s+/g, " ").trim());
      record[col.key] = text;
      if (text) nonEmpty = true;
    });
    if (nonEmpty) sampleRows.push(record);
  }
  for (const [index, col] of columnDefs.entries()) {
    const list: string[] = [];
    for (const cells of dataRows) {
      const text = sampleText(String(cells[index] ?? "").replace(/\s+/g, " ").trim());
      if (text && !list.includes(text)) list.push(text);
      if (list.length >= MAX_SAMPLES_PER_COLUMN) break;
    }
    samplesByKey.set(col.key, list);
  }

  const columns: DetectedColumnOption[] = columnDefs.map((col) => ({
    ...col,
    sampleValues: samplesByKey.get(col.key) ?? [],
  }));

  const detectedMap = autoDetectColumnMap(columns);
  const { effectiveMap, missingRequired } = resolveEffectiveMap(columnDefs, detectedMap, columnMap);
  const gaps = emptyGaps();
  const cleanFile = fileName?.replace(/\s+/g, " ").trim().slice(0, 200);
  const source = cleanFile ? `csv:${cleanFile}` : "csv:pasted";

  if (missingRequired.length) {
    return { columns, sampleRows, detectedMap, effectiveMap, missingRequired, rows: [], gaps, source };
  }

  const indexByKey = new Map(columnDefs.map((col, idx) => [col.key, idx]));
  const rawRows: Record<string, unknown>[] = [];
  const usedIds = new Set<string>();

  dataRows.forEach((cells, rowIdx) => {
    const valueOf = (field: ColumnField): string => {
      const key = effectiveMap[field];
      if (!key) return "";
      const colIdx = indexByKey.get(key);
      return colIdx === undefined ? "" : String(cells[colIdx] ?? "").trim();
    };
    const explicitId = rowIdColIndex >= 0 ? String(cells[rowIdColIndex] ?? "").trim() : "";
    const rowId = csvRowId(explicitId, rowIdx + 1, usedIds);

    if (effectiveMap.agentIgnore && isIgnoredFlag(valueOf("agentIgnore"))) {
      gaps.ignoredRows?.push({
        rowId,
        itemName: valueOf("itemName"),
        sku: valueOf("sku"),
      });
      return;
    }

    rawRows.push({
      rowId,
      status: valueOf("status"),
      unitType: effectiveMap.unitType ? valueOf("unitType") : DEFAULT_SINGLE_UNIT_LABEL,
      roomType: valueOf("roomType"),
      costCode: valueOf("costCode"),
      itemName: valueOf("itemName"),
      sku: valueOf("sku"),
      qty: valueOf("qty"),
      reference: valueOf("reference"),
    });
  });

  const rows = collectRows(rawRows, gaps);
  return { columns, sampleRows, detectedMap, effectiveMap, missingRequired, rows, gaps, source };
}
