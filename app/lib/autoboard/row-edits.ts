// A person's edits to a project's rows, applied on top of what the sheet said.
//
// The stored rows stay a reading of the sheet, replaced wholesale by a refresh.
// These edits are the reviewer's work and live beside them, keyed by row id, so
// a refresh keeps them:
//
// - a MANUAL row is one added by hand, for a project with no sheet behind it
//   (a blank project, or one seeded from a tracked definition). A project with
//   a sheet gets new rows written into the sheet instead (sheet-write.ts), so
//   the sheet stays the single record.
// - an EXCLUDED row is removed from every board and every gap list. The
//   snapshot taken at removal is what the Removed list shows, and Restore is
//   just forgetting the exclusion.
// - a PIN places a row on one slot of one board type (see SlotPin in types.ts).
// - an OVERRIDE replaces some of a row's fields (name, unit type, room, ...).
// - a board TITLE renames one board; a CUSTOM board is one a person declared
//   (see CustomBoardDef in types.ts).
//
// Pure: no storage here. app/lib/autoboard-row-edits.ts persists these in D1.

import { COLLAGE_TYPES, ITEM_PRESETS } from "../collage.ts";
import {
  BOARD_KIND_LABELS,
  LIGHTING_SCOPE_LABEL,
  LIGHTING_TIERS,
  boardIdFor,
  boardTypesForRoom,
  lightingScopeLabel,
  slugify,
} from "./match.ts";
import { normalizeRoomLabel, normalizedRow } from "./source.ts";
import type { CollageType, CustomBoardDef, LibraryRow, SlotPin } from "./types.ts";

// A board as it was when removed: enough to name it in the Removed list. A
// board has no rows of its own to snapshot — a room's worth of items, not one
// row — so this names the board itself rather than reusing LibraryRow.
export type RemovedBoardSnapshot = {
  id: string;
  title: string;
  unitType: string;
  roomLabel: string;
  kindLabel: string;
};

// Local reviewer overrides for any row (sheet-backed or manual). Applied on
// every read so edits to a row's name, unit type, room, cost code, SKU, qty,
// reference URL, or status take effect immediately and survive a sheet refresh.
export type RowOverride = {
  itemName?: string;
  unitType?: string;
  roomType?: string;
  costCode?: string;
  sku?: string;
  qty?: number;
  reference?: string;
  status?: string;
};

export type RowEdits = {
  manual: LibraryRow[];
  excluded: Map<string, LibraryRow>;
  excludedBoards: Map<string, RemovedBoardSnapshot>;
  pins: Map<string, SlotPin>;
  overrides?: Map<string, RowOverride>;
  boardTitles?: Map<string, string>;
  customBoards?: Map<string, CustomBoardDef>;
};

export function emptyRowEdits(): RowEdits {
  return {
    manual: [],
    excluded: new Map(),
    excludedBoards: new Map(),
    pins: new Map(),
    overrides: new Map(),
    boardTitles: new Map(),
    customBoards: new Map(),
  };
}

export const MANUAL_ROW_PREFIX = "manual-";

export function isManualRowId(rowId: string): boolean {
  return rowId.startsWith(MANUAL_ROW_PREFIX);
}

export function validateRowOverride(value: unknown): RowOverride {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("A row edit must be an object of fields to update.");
  }
  const input = value as Record<string, unknown>;
  const patch: RowOverride = {};
  const cleanText = (raw: unknown) => String(raw ?? "").replace(/\s+/g, " ").trim();

  if ("itemName" in input) {
    const itemName = cleanText(input.itemName);
    if (!itemName) throw new Error("Give the item a name.");
    patch.itemName = itemName;
  }
  if ("unitType" in input) {
    const unitType = cleanText(input.unitType);
    if (!unitType) throw new Error("Give the item a unit type.");
    patch.unitType = unitType;
  }
  if ("roomType" in input) {
    const roomType = cleanText(input.roomType);
    if (!roomType) throw new Error("Give the item a room.");
    patch.roomType = roomType;
  }
  if ("costCode" in input) patch.costCode = cleanText(input.costCode);
  if ("sku" in input) patch.sku = String(input.sku ?? "").trim();
  if ("reference" in input) patch.reference = String(input.reference ?? "").trim();
  if ("status" in input) patch.status = String(input.status ?? "").trim().toLowerCase();
  if ("qty" in input) {
    const parsed = Number.parseFloat(String(input.qty ?? ""));
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("Quantity must be a positive number.");
    patch.qty = parsed;
  }
  return patch;
}

function applyRowOverride(row: LibraryRow, override: RowOverride | undefined): LibraryRow {
  if (!override) return row;
  const nextRoomRaw = override.roomType !== undefined ? override.roomType.trim() : "";
  return {
    ...row,
    itemName: override.itemName?.trim() || row.itemName,
    unitType: override.unitType?.trim() || row.unitType,
    roomLabel: nextRoomRaw ? normalizeRoomLabel(nextRoomRaw) : row.roomLabel,
    roomOriginal: nextRoomRaw || row.roomOriginal,
    costCode: override.costCode !== undefined ? override.costCode : row.costCode,
    sku: override.sku !== undefined ? override.sku : row.sku,
    qty: override.qty !== undefined && override.qty > 0 ? override.qty : row.qty,
    reference: override.reference !== undefined ? override.reference : row.reference,
    status: override.status !== undefined ? override.status : row.status,
  };
}

// The rows a project's boards are built from: the stored rows, then the manual
// ones in the order they were added, minus anything excluded, with any local
// field overrides applied on top. Manual rows come last so a hand-added row
// never displaces a sheet row that matched the same slot first — a person who
// wants it there pins it.
export function applyRowEdits(rows: LibraryRow[], edits: RowEdits): LibraryRow[] {
  const seen = new Set<string>();
  const result: LibraryRow[] = [];
  for (const row of [...rows, ...edits.manual]) {
    if (edits.excluded.has(row.rowId) || seen.has(row.rowId)) continue;
    seen.add(row.rowId);
    result.push(applyRowOverride(row, edits.overrides?.get(row.rowId)));
  }
  return result;
}

// A whole board removed entirely, as distinct from a row excluded off every
// board: this drops the board itself, not its rows, so the rows remain (and
// still count) toward any OTHER board they belong to. Unlike applyRowEdits,
// this cannot run before buildBoards/previewBoards — a board's id does not
// exist until one of them assigns it — so callers apply it to the boards
// array each produces, rather than to the row list going in. boardIdFor is
// deterministic, so a preview board and its eventual built board share an id;
// applying this the same way on both sides is what keeps them agreeing on
// which boards exist.
export function excludeBoards<T extends { id: string }>(boards: T[], excludedBoards: Iterable<string>): T[] {
  const ids = excludedBoards instanceof Set ? excludedBoards : new Set(excludedBoards);
  return boards.filter((board) => !ids.has(board.id));
}

// Applies custom reviewer titles to preview and built boards identically.
// Blank/absent titles fall back to the derived board title.
export function applyBoardTitles<T extends { id: string; title: string }>(
  boards: T[],
  boardTitles?: Map<string, string> | Record<string, string>,
): T[] {
  if (!boardTitles) return boards;
  const lookup = (id: string) => (boardTitles instanceof Map ? boardTitles.get(id) : boardTitles[id]);
  return boards.map((board) => {
    const custom = lookup(board.id)?.trim();
    return custom ? { ...board, title: custom } : board;
  });
}

// A hand-entered row, normalized by the same function the sheet reader uses,
// so it cannot enter in a shape the sheet path would have rejected. The three
// fields the reader requires are required here too, with a message that names
// the missing one instead of the row silently building no board.
export function manualRow(input: Record<string, unknown>, id = `${MANUAL_ROW_PREFIX}${crypto.randomUUID()}`): LibraryRow {
  const row = normalizedRow({ ...input, rowId: id });
  if (!row.itemName) throw new Error("Give the item a name.");
  if (!row.unitType) throw new Error("Give the item a unit type; boards are built per unit type.");
  if (!row.roomLabel) throw new Error("Give the item a room; the room decides which boards it can be on.");
  return row;
}

// Pins name a board type and one of its preset slots. The lighting board has
// no preset slots to pin to — every fixture it finds is already on it — and a
// misspelt slot would silently do nothing, so both are refused here rather than
// stored.
export function validatePin(value: unknown): SlotPin {
  if (!value || typeof value !== "object") throw new Error("A pin is { collageType, slotId }.");
  const { collageType, slotId } = value as { collageType?: unknown; slotId?: unknown };
  const type = String(collageType ?? "");
  if (!(COLLAGE_TYPES as readonly string[]).includes(type)) throw new Error(`"${type}" is not a board type.`);
  if (type === "lighting_collage") {
    // No fixed slot to name: every fixture gets its own slot, keyed by its
    // row id (lightingSlotId), not one of these. Pinning here means "place
    // this row on the lighting board regardless of what isLightFixture and
    // the substitute rule say" — the same override a pin is everywhere else
    // — so the slot name is not meaningful and is normalized rather than
    // validated against a list.
    return { collageType: "lighting_collage", slotId: "light_fixture" };
  }
  const slot = String(slotId ?? "");
  const presets = ITEM_PRESETS[type as CollageType] ?? [];
  if (!presets.some((preset) => preset.id === slot)) {
    throw new Error(`"${slot}" is not a slot on the ${type} board. Its slots are: ${presets.map((preset) => preset.id).join(", ")}.`);
  }
  return { collageType: type as CollageType, slotId: slot };
}

// The slots a row in a given room could be pinned to, for a picker: every
// preset slot of every board type the room maps to, plus a standing option to
// force the row onto the unit's lighting board. The lighting board has no
// preset slots to list — every fixture gets its own slot, keyed by its row id
// — so this is one fixed choice rather than one per slot, and it is offered
// for EVERY room, including one with no board type of its own: the lighting
// board spans every room in the unit, and this is the one way to place a
// fixture isLightFixture's rules missed, or one that lives in a room (a
// living room, a foyer) with no board of its own to be "unmapped" on at all.
export function pinChoices(boardTypes: CollageType[]): { collageType: CollageType; slotId: string; role: string }[] {
  const choices: { collageType: CollageType; slotId: string; role: string }[] = [];
  for (const collageType of boardTypes) {
    if (collageType === "lighting_collage") continue;
    for (const preset of ITEM_PRESETS[collageType] ?? []) {
      choices.push({ collageType, slotId: preset.id, role: preset.role });
    }
  }
  choices.push({ collageType: "lighting_collage" as CollageType, slotId: "light_fixture", role: "any light fixture" });
  return choices;
}

export function defaultRoomForCollageType(collageType: CollageType): string {
  if (collageType === "lighting_collage") return LIGHTING_SCOPE_LABEL;
  if (collageType === "kitchen_material_palette" || collageType === "appliance_collage") return "Kitchen";
  return "Primary Bath";
}

// Validates an explicit Kitchen, Bath, or Lighting board declaration. Keeps
// Confirmed Decision 2's architectural discipline: Kitchen/Appliance boards
// stay Kitchen-scoped, Bath Fixture/Tile boards stay Bath-scoped, and Lighting
// boards use unit-wide All Rooms (or an alternate All Rooms scheme).
export function validateCustomBoard(value: unknown): CustomBoardDef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("A custom board requires { unitType, roomLabel, collageType }.");
  }
  const input = value as Record<string, unknown>;
  const type = String(input.collageType ?? "").trim();
  if (!(COLLAGE_TYPES as readonly string[]).includes(type)) {
    throw new Error(`"${type}" is not a supported Kitchen, Bath, or Lighting board type.`);
  }
  const collageType = type as CollageType;
  const unitType = String(input.unitType ?? "").replace(/\s+/g, " ").trim();
  if (!unitType) throw new Error("Give the board a unit type.");

  const rawRoom = String(input.roomLabel ?? "").replace(/\s+/g, " ").trim();
  let roomLabel: string;
  if (collageType === "lighting_collage") {
    // Normalized like any room label, so the rows a person moves onto an
    // alternate scheme (a row override, normalized the same way) land in it.
    roomLabel = normalizeRoomLabel(rawRoom) || LIGHTING_SCOPE_LABEL;
    const slug = slugify(roomLabel);
    // Unit-wide only. A lighting board on a real room ("Bath 2") would be an
    // isolated scope over that room's rows, silently taking them off the
    // room's own fixture and tile boards.
    if (slug !== slugify(LIGHTING_SCOPE_LABEL) && !slug.startsWith(`${slugify(LIGHTING_SCOPE_LABEL)}-`)) {
      throw new Error(
        `${BOARD_KIND_LABELS[collageType]} boards are unit-wide: use "${LIGHTING_SCOPE_LABEL}", or an alternate scheme such as "${LIGHTING_SCOPE_LABEL} — Alt 1".`,
      );
    }
    // A tier board's scope ("All Rooms — Good") is never declared: the tier
    // boards come from the sheet's Good/Better/Best tags alone.
    if (LIGHTING_TIERS.some((tier) => slugify(lightingScopeLabel(tier)) === slug)) {
      throw new Error(`"${roomLabel}" is a Good/Better/Best lighting board; those come from the sheet's tier tags.`);
    }
  } else {
    roomLabel = normalizeRoomLabel(rawRoom || defaultRoomForCollageType(collageType));
    if (!roomLabel) throw new Error("Give the board a room.");
    const isKitchenType = collageType === "kitchen_material_palette" || collageType === "appliance_collage";
    if (isKitchenType && !/\bkitchen\b|\bpantry\b|\bbar\b|\bkitchenette\b/i.test(roomLabel)) {
      throw new Error(`${BOARD_KIND_LABELS[collageType]} requires a Kitchen room label (for example, "Kitchen" or "Kitchen — Alt 1").`);
    }
    if (!isKitchenType && !/\bbath\b|\bpowder\b|\bensuite\b|\brestroom\b|\bwashroom\b/i.test(roomLabel)) {
      throw new Error(`${BOARD_KIND_LABELS[collageType]} requires a Bath or Powder room label (for example, "Primary Bath" or "Bath 2").`);
    }
  }

  const id = boardIdFor(unitType, roomLabel, collageType);
  const title = typeof input.title === "string" ? input.title.replace(/\s+/g, " ").trim() : "";
  const autoMapped = boardTypesForRoom(roomLabel).includes(collageType) ||
    (collageType === "lighting_collage" && roomLabel === LIGHTING_SCOPE_LABEL);
  const isolateScope = input.isolateScope === true || !autoMapped;

  return {
    id,
    unitType,
    roomLabel,
    collageType,
    ...(title ? { title } : {}),
    ...(isolateScope ? { isolateScope: true } : {}),
  };
}

// Computes the pin changes needed to make `winnerRowId` win `(collageType, slotId)`
// inside `(unitType, roomLabel)` on one click: clears any competing explicit
// pins on that exact slot in the same room scope and pins `winnerRowId`.
//
// A lighting pin competes with nothing: every fixture gets its own slot on the
// lighting board, and every lighting pin is the same `light_fixture`
// placeholder (validatePin), so "the other pins on this slot" would be every
// fixture a person placed by hand across the unit. Swapping there only pins
// the winner.
export function swapSlotWinnerPins(params: {
  rows: LibraryRow[];
  pins: Map<string, SlotPin>;
  unitType: string;
  roomLabel: string;
  collageType: CollageType;
  slotId: string;
  winnerRowId: string;
}): { clearRowIds: string[]; pin: SlotPin } {
  const validPin = validatePin({ collageType: params.collageType, slotId: params.slotId });
  if (validPin.collageType === "lighting_collage") return { clearRowIds: [], pin: validPin };
  const targetUnit = params.unitType.trim().toLowerCase();
  const targetRoom = normalizeRoomLabel(params.roomLabel).toLowerCase();
  const clearRowIds: string[] = [];

  for (const row of params.rows) {
    if (row.rowId === params.winnerRowId) continue;
    if (row.unitType.trim().toLowerCase() !== targetUnit) continue;
    if (row.roomLabel.trim().toLowerCase() !== targetRoom) continue;
    const existing = params.pins.get(row.rowId);
    if (
      existing &&
      existing.collageType === validPin.collageType &&
      existing.slotId === validPin.slotId
    ) {
      clearRowIds.push(row.rowId);
    }
  }

  return { clearRowIds, pin: validPin };
}
