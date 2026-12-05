// Autoboard analysis: turns normalized library rows into per-unit, per-room
// collage board definitions targeting the app's own ITEM_PRESETS slots.
// Every ambiguity (slot conflict, unmapped item, missing image) is recorded
// as a gap instead of being silently resolved.
//
// This is the shared core: the CLI (scripts/autoboard/lib/match.mjs, which
// re-exports everything here) and the web review board run the SAME rules, so
// a board built in the browser and a board built on the operator's machine
// agree by construction rather than by two implementations staying in sync.
//
// Image resolution is NOT here. buildBoards takes a `resolveImages` function
// injected by its caller: the CLI passes a filesystem reader, and the web side
// passes a lookup over images it has already fetched. The contract is
// SYNCHRONOUS — buildBoards consumes the returned array immediately and has no
// await anywhere — so an async caller must pre-resolve into a Map first and
// pass `(rowId) => map.get(rowId) ?? []`.

import { ITEM_PRESETS } from "../collage.ts";
import { emptyGaps, normalizeRoomLabel, roomKey } from "./source.ts";
import { resolveTileCode } from "./tiles.ts";
import type {
  Board,
  BoardItem,
  BuildBoardsOptions,
  CollageType,
  CustomBoardDef,
  Gaps,
  LibraryRow,
  SlotAssignment,
  SlotConflict,
  SlotPin,
  SubstituteRecord,
} from "./types.ts";

export const BOARD_KIND_LABELS: Record<CollageType, string> = {
  kitchen_material_palette: "Material Palette",
  appliance_collage: "Appliance Collage",
  bathroom_fixture_collage: "Fixture Collage",
  bathroom_tile_collage: "Tile Collage",
  lighting_collage: "Lighting Collage",
};

const BOARD_KIND_SLUGS: Record<CollageType, string> = {
  kitchen_material_palette: "material",
  appliance_collage: "appliance",
  bathroom_fixture_collage: "fixture",
  bathroom_tile_collage: "tile",
  lighting_collage: "lighting",
};

// Canonical on-brand display casing. Smartsheet item names mix ALL CAPS, all
// lower, and Title Case for the same manufacturer, so matching below is
// case-insensitive — but the string returned always uses the brand's own
// styling (e.g. "Hansgrohe", not the sheet's literal casing) so prompts don't
// read like "hansgrohe" sitting next to "Elm Surfaces".
const KNOWN_BRANDS = [
  "LG", "Miele", "Brizo", "BLANCO", "InSinkErator", "Kohler", "AXOR", "Hansgrohe",
  "GROHE", "TOTO", "Duravit", "Delta", "Westbrass", "Thermador", "Zephyr",
  "Panasonic", "Victoria + Albert", "V+A", "Rohl", "House of Rohl", "Newport Brass",
  "Emtek",
];

// Rows matching any of these never belong on a presentation board, regardless
// of slot (concealed/rough parts and sanitaryware were also removed from the
// human-built deck per the handoff doc §7).
const GLOBAL_EXCLUSIONS = [
  /\brough[\s-]?in\b/i,
  /\btoilet\b/i,
  /\bwater closet\b/i,
  /\bflush lever\b/i,
  /\bdrain\b/i,
  /\bwaste\b/i,
  /\bsupply\b/i,
  /\bexhaust fan\b/i,
];

// Slot rules: each preset slot id maps to an array of alternative rules; a row
// matches a slot when ANY rule matches. A rule matches when the cost code
// starts with `cost` (if given), at least one `any` pattern hits the item
// name, and no `none` pattern hits it.
const SLOT_RULES: Record<CollageType, Record<string, SlotRule[]>> = {
  kitchen_material_palette: {
    wood: [{ any: [/\bcabinet\b/i, /wood (?:sample|panel)/i] }],
    countertop: [{ any: [/countertop/i, /counter top/i, /quartz/i, /\bslab\b/i] }],
    faucet: [
      { cost: "11 45", any: [/faucet/i, /pot filler/i], none: [/shower/i, /\btub\b/i, /valve/i] },
      { cost: "1145", any: [/faucet/i, /pot filler/i], none: [/shower/i, /\btub\b/i, /valve/i] },
      { cost: "22", any: [/faucet/i, /pot filler/i], none: [/shower/i, /\btub\b/i, /valve/i] },
      { blankCostOnly: true, any: [/faucet/i, /pot filler/i], none: [/shower/i, /\btub\b/i, /valve/i] },
    ],
    hardware: [
      { cost: "09 00", any: [/\bpull\b/i, /\bknob\b/i, /handle/i] },
      { cost: "0900", any: [/\bpull\b/i, /\bknob\b/i, /handle/i] },
      { cost: "08", any: [/\bcabinet\s+(?:pull|knob|handle)s?\b/i, /\bdrawer\s+(?:pull|knob)s?\b/i] },
      { cost: "12", any: [/\bcabinet\s+(?:pull|knob|handle)s?\b/i, /\bdrawer\s+(?:pull|knob)s?\b/i] },
      { blankCostOnly: true, any: [/\bcabinet\s+(?:pull|knob|handle)s?\b/i, /\bdrawer\s+(?:pull|knob)s?\b/i] },
    ],
    light_fixture: [
      { cost: "26 51", any: [/./] },
      { cost: "2651", any: [/./] },
      { any: [/pendant/i, /chandelier/i, /sconce/i, /\blight\b/i] },
    ],
    flooring: [{ any: [/floor/i] }],
  },
  appliance_collage: {
    refrigerator: [{ any: [/refrigerator/i, /\bfridge\b/i] }],
    // A pro range is the kitchen's cooking appliance, so it takes the cooktop
    // slot. `none` keeps the range HOOD out of it: "Zephyr Monsoon II 48 Hood
    // Insert" and "range hood" both contain "range" for a regex, and the hood
    // has its own slot two lines down.
    cooktop: [
      { any: [/cooktop/i, /cook top/i, /range top/i, /induction/i] },
      { any: [/\brange\b/i], none: [/hood/i, /microwave/i] },
    ],
    range_hood: [{ any: [/\bhood\b/i] }],
    oven: [{ any: [/\boven\b/i] }],
    dishwasher: [{ any: [/dishwasher/i] }],
  },
  bathroom_fixture_collage: {
    vanity_faucet: [
      { cost: "11 45", any: [/faucet/i, /lavatory/i], none: [/\btub\b/i, /shower/i, /kitchen/i] },
      { cost: "1145", any: [/faucet/i, /lavatory/i], none: [/\btub\b/i, /shower/i, /kitchen/i] },
      { cost: "22", any: [/faucet/i, /lavatory\s+faucet/i, /basin\s+faucet/i], none: [/\btub\b/i, /shower/i, /kitchen/i] },
      { blankCostOnly: true, any: [/faucet/i], none: [/\btub\b/i, /shower/i, /kitchen/i, /valve/i] },
    ],
    shower_head: [{ any: [/shower\s?head/i, /showerhead/i, /rain\s?head/i, /raincan/i] }],
    valve_trim: [{ any: [/valve trim/i, /shower trim/i, /trim kit/i, /thermostatic/i, /pressure balance/i, /diverter trim/i] }],
    cabinet_hardware: [
      { cost: "09 00", any: [/\bpull\b/i, /\bknob\b/i] },
      { cost: "0900", any: [/\bpull\b/i, /\bknob\b/i] },
      { cost: "08", any: [/\bcabinet\s+(?:pull|knob)s?\b/i, /\bdrawer\s+(?:pull|knob)s?\b/i] },
      { cost: "12", any: [/\bcabinet\s+(?:pull|knob)s?\b/i, /\bdrawer\s+(?:pull|knob)s?\b/i] },
      { blankCostOnly: true, any: [/\bcabinet\s+(?:pull|knob)s?\b/i, /\bdrawer\s+(?:pull|knob)s?\b/i] },
    ],
    light_fixture: [
      { cost: "26 51", any: [/./] },
      { cost: "2651", any: [/./] },
      { any: [/sconce/i, /vanity light/i, /pendant/i, /\blight\b/i] },
    ],
    vanity_wood: [{ any: [/vanity/i], none: [/faucet/i, /light/i, /top/i] }],
    main_tile: [{ any: [/tile/i], none: [/accent/i, /mosaic/i] }],
    // Deliberately narrower than the tile board's accent rule (/accent/i,
    // /mosaic/i): on a FIXTURE board this competes with the tile-assignment
    // path below, so it only claims a row that names itself a tile. A
    // library whose tiles are photos rather than rows (Wieland) still gets
    // its accent from tile-assignments.json exactly as before.
    accent_tile: [{ any: [/accent tile/i, /mosaic tile/i] }],
    countertop: [{ any: [/countertop/i, /counter top/i, /quartz/i, /marble/i, /granite/i] }],
  },
  bathroom_tile_collage: {
    wall_tile: [{ any: [/wall tile/i, /\bWT\d/] }],
    floor_tile: [{ any: [/floor tile/i, /\bFT\d/] }],
    accent_tile: [{ any: [/accent/i, /mosaic/i, /\bAT\d/] }],
    vanity_wood: [{ any: [/vanity/i], none: [/faucet/i, /light/i, /top/i] }],
    countertop: [{ any: [/countertop/i, /counter top/i, /quartz/i, /marble/i, /granite/i] }],
    metal_finish: [{ any: [/metal finish/i, /finish sample/i] }],
  },
  // Kinds, not a roster. The lighting board takes EVERY fixture in a unit (see
  // lightingFixtures) and uses these only to name each one and to order the
  // board; a fixture matching none of them is still placed, as a "light
  // fixture". Membership itself is decided by LIGHT_FIXTURE_RULES below.
  lighting_collage: {
    chandelier: [{ any: [/chandelier/i] }],
    pendant: [{ any: [/pendant/i] }],
    ceiling_light: [{ any: [/flush[\s-]?mount/i, /ceiling (?:light|fixture|mount)/i, /downlight/i, /recessed/i] }],
    sconce: [{ any: [/sconce/i] }],
    vanity_light: [{ any: [/vanity light/i, /vanity fixture/i, /bath bar/i] }],
    lamp: [{ any: [/\blamp\b/i], none: [/lamping/i] }],
  },
};

// What counts as a light fixture for the unit-wide lighting board. Broader
// than the room boards' single light_fixture slot on purpose: that slot wants
// the one fixture that belongs on a kitchen or bath palette, this board wants
// every fixture in the unit. A luminaire cost code (26 51) qualifies a row on
// its own; otherwise its name has to read as a fixture rather than merely
// contain "light" — "Light Gray Grout" is a grout. Bulbs, lamping specs,
// controls and budget lines are not fixtures.
const LIGHT_FIXTURE_NAME_PATTERNS = [
  /pendant/i,
  /chandelier/i,
  /sconce/i,
  /\blamp\b/i,
  /flush[\s-]?mount/i,
  /downlight/i,
  /recessed/i,
  /\blights?\s+(?:fixture|bar|kit)\b/i,
  /\b(?:vanity|ceiling|wall|island|accent|picture|step|closet|cove|linear|track|under[\s-]?cabinet|surface[\s-]?mount|led)\s+light(?:s|ing)?\b/i,
  /\blighting\b/i,
];
const LIGHT_FIXTURE_EXCLUSIONS = [
  /\bbulbs?\b/i,
  /\blamping\b/i,
  /light rail/i,
  /lightweight/i,
  /\bswitch/i,
  /\bdimmer/i,
  /transformer/i,
  /\bdriver\b/i,
  /allowance/i,
  /lighting (?:plan|schedule|package)\b/i,
];
const LIGHT_FIXTURE_RULES: SlotRule[] = [
  { cost: "26 51", any: [/./], none: LIGHT_FIXTURE_EXCLUSIONS },
  { cost: "2651", any: [/./], none: LIGHT_FIXTURE_EXCLUSIONS },
  { any: LIGHT_FIXTURE_NAME_PATTERNS, none: LIGHT_FIXTURE_EXCLUSIONS },
];

// Tile boards only exist when the room actually specifies a tile scheme.
const TILE_GATE_SLOTS = ["wall_tile", "floor_tile", "accent_tile"];

// The bath match is wider than it was ("Ensuite", "Guest Bath"), but only ever
// ADDS boards: every label the narrower match gave boards still matches, to the
// same types, and normalizeRoomLabel keeps such a label exactly as it was — so
// no existing board's id moves (see hadEstablishedRoomBoards in source.ts).
export function boardTypesForRoom(roomLabel: unknown): CollageType[] {
  const lower = normalizeRoomLabel(roomLabel).toLowerCase();
  if (/^kitchen$/.test(lower)) return ["kitchen_material_palette", "appliance_collage"];
  if (/^(bath\b|primary bath|secondary bath|powder|ensuite\b)/.test(lower) || /\bbath\b/.test(lower)) {
    return ["bathroom_fixture_collage", "bathroom_tile_collage"];
  }
  return [];
}

type SlotRule = { cost?: string; blankCostOnly?: boolean; any: RegExp[]; none?: RegExp[] };

function ruleMatches(rule: SlotRule, row: LibraryRow): boolean {
  if (rule.blankCostOnly && row.costCode.trim() !== "") return false;
  if (rule.cost && !row.costCode.toLowerCase().startsWith(rule.cost.toLowerCase())) return false;
  if (!rule.any.some((pattern) => pattern.test(row.itemName))) return false;
  if (rule.none?.some((pattern) => pattern.test(row.itemName))) return false;
  return true;
}

// Exclusions describe what the item IS, not what it ships with or without —
// so strip trailing "with ..." accessory clauses ("Faucet with Pop-Up Drain"
// is a faucet) and "Less ..." omission clauses ("Faucet - Less Drain
// Assembly" is still a faucet, sold without one; "Linear Shower Drain" with
// neither clause is a real drain).
function coreItemName(itemName: string): string {
  return itemName.replace(/\bwith\b.*$/i, "").replace(/\bless\b.*$/i, "");
}

function globallyExcluded(row: LibraryRow): boolean {
  const coreName = coreItemName(row.itemName);
  return GLOBAL_EXCLUSIONS.some((pattern) => pattern.test(coreName));
}

function slotMatches(collageType: CollageType, slotId: string, row: LibraryRow): boolean {
  if (globallyExcluded(row)) return false;
  const rules = SLOT_RULES[collageType]?.[slotId] ?? [];
  return rules.some((rule) => ruleMatches(rule, row));
}

export function isLightFixture(row: LibraryRow): boolean {
  if (globallyExcluded(row)) return false;
  return LIGHT_FIXTURE_RULES.some((rule) => ruleMatches(rule, row));
}

const LIGHTING_TYPE: CollageType = "lighting_collage";

// A fixture's kind, from the lighting presets in ITEM_PRESETS order. That
// order doubles as the board's order: a chandelier or pendant is the most
// visually substantial fixture, so it leads the board and becomes the hero
// (heroFor has no ranking for this type and falls back to the first item).
function lightingKind(row: LibraryRow): { rank: number; role: string } {
  const presets = ITEM_PRESETS[LIGHTING_TYPE] ?? [];
  const index = presets.findIndex((preset) => slotMatches(LIGHTING_TYPE, preset.id, row));
  if (index === -1) return { rank: presets.length, role: "light fixture" };
  return { rank: index, role: presets[index].role };
}

export function extractBrand(itemName: string): string {
  const lowerName = itemName.toLowerCase();
  for (const brand of KNOWN_BRANDS) {
    if (lowerName.startsWith(brand.toLowerCase())) return brand;
  }
  return "";
}

// Smartsheet's good/better/best alternates are typed onto the item name
// itself, not into a column of their own, and rows in the wild use either end
// of the string for it: a leading "-Better- option - Duo Pendant" (the
// original convention) or a trailing "Dimple Wall Sconce - BETTER" (seen on
// the Penthouse lighting rows — no "option" wording, tier word bare at the
// end). Both are sheet bookkeeping, not part of the product's name, so split
// whichever is present off: the tier (lowercased) goes on item.tier and the
// rest becomes the actual name.
const TIER_PREFIX_PATTERN = /^\s*-\s*(Good|Better|Best)\s*-\s*option\s*-\s*/i;
const TIER_SUFFIX_PATTERN = /\s*-\s*(Good|Better|Best)\s*$/i;

export function extractTier(itemName: string): { name: string; tier: string | undefined } {
  const prefix = TIER_PREFIX_PATTERN.exec(itemName);
  if (prefix) return { name: itemName.slice(prefix[0].length), tier: prefix[1].toLowerCase() };
  const suffix = TIER_SUFFIX_PATTERN.exec(itemName);
  if (suffix) return { name: itemName.slice(0, suffix.index), tier: suffix[1].toLowerCase() };
  return { name: itemName, tier: undefined };
}

// A row a project marked as a substitute for another row (source.mjs's
// normalizedStatus). It may never win a slot automatically: an alternative
// replaces the preferred product only when a person decides it does, and a
// substitute that slips into a slot silently renders a material nobody chose.
// Measured on 651 Belmont: with the rows named as the recommendations document
// names them the regexes fill 28 of 30 slots correctly, but reword each row the
// way another person would write the same schedule line and 7 of the 13 lost
// slots go to an alternative rather than going empty — a wrong board with a
// clean gaps.md (artifacts/typesafe-experiments/RESULTS.md, arm 3). The review
// UI still lists these rows for manual selection; only auto-assignment skips
// them.
const SUBSTITUTE_STATUS = "alternative";

export function isSubstitute(row: LibraryRow): boolean {
  return row.status === SUBSTITUTE_STATUS;
}

// Assign a room's rows to a board type's preset slots, in preset order.
// The first matching row (by source order) wins a slot; other matches are
// recorded as alternates but stay available for later slots. Substitutes are
// held back and returned separately, so a caller can report which slot each one
// was kept out of.
//
// `pins` are a person's explicit placements (see SlotPin). A row pinned to a
// slot on THIS board type is a candidate for that slot only, ahead of every
// rule match, and never for another slot here; a pin on a different board type
// has no effect on this one. A pin is a decision, so it also overrides the
// substitute hold-back and the name rules: the person chose that row for that
// slot, whatever the row is called.
export function assignSlots(
  rows: LibraryRow[],
  collageType: CollageType,
  pins?: Map<string, SlotPin>,
): { filled: SlotAssignment[]; unmapped: LibraryRow[]; conflicts: SlotConflict[]; substitutes: SubstituteRecord[] } {
  const presets = ITEM_PRESETS[collageType] ?? [];
  const presetIds = new Set(presets.map((preset) => preset.id));
  const pinnedTo = new Map<string, LibraryRow[]>();
  const pinnedRowIds = new Set<string>();
  for (const row of rows) {
    const pin = pins?.get(row.rowId);
    if (!pin || pin.collageType !== collageType || !presetIds.has(pin.slotId)) continue;
    pinnedRowIds.add(row.rowId);
    if (!pinnedTo.has(pin.slotId)) pinnedTo.set(pin.slotId, []);
    pinnedTo.get(pin.slotId)!.push(row);
  }
  const assignedRowIds = new Set<string>();
  const filled: SlotAssignment[] = [];
  const conflicts: SlotConflict[] = [];
  const substitutes: SubstituteRecord[] = [];
  const heldBack = new Set<string>();
  for (const preset of presets) {
    const candidates: LibraryRow[] = [];
    for (const row of pinnedTo.get(preset.id) ?? []) {
      if (!assignedRowIds.has(row.rowId)) candidates.push(row);
    }
    for (const row of rows) {
      if (pinnedRowIds.has(row.rowId) || assignedRowIds.has(row.rowId) || !slotMatches(collageType, preset.id, row)) continue;
      if (isSubstitute(row)) {
        substitutes.push({ slotId: preset.id, collageType, rowId: row.rowId, itemName: row.itemName, sku: row.sku });
        heldBack.add(row.rowId);
        continue;
      }
      candidates.push(row);
    }
    if (!candidates.length) continue;
    const [winner, ...alternates] = candidates;
    assignedRowIds.add(winner.rowId);
    filled.push({ preset, row: winner, alternates });
    if (alternates.length) {
      conflicts.push({
        slotId: preset.id,
        collageType,
        picked: { rowId: winner.rowId, itemName: winner.itemName },
        alternates: alternates.map((row) => ({ rowId: row.rowId, itemName: row.itemName })),
      });
    }
  }
  // A held-back substitute is reported as a substitute, not as an unmapped
  // row, so each row shows up in exactly one section of gaps.md. One that
  // matched no slot at all stays unmapped like any other row.
  const unmapped = rows.filter((row) => !assignedRowIds.has(row.rowId) && !heldBack.has(row.rowId));
  return { filled, unmapped, conflicts, substitutes };
}

// ---------------------------------------------------------------------------
// Board building
// ---------------------------------------------------------------------------

// The board's stable identity. Shared so the preview the web review board
// stores and the board the pipeline later builds carry the same id — a preview
// whose id drifted from its board would orphan every note and selection made
// against it.
export function boardIdFor(unitType: string, roomLabel: string, collageType: CollageType): string {
  return `${slugify(unitType)}-${slugify(roomLabel)}-${BOARD_KIND_SLUGS[collageType]}`;
}

export function slugify(value: unknown): string {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// Reserve one of the model's 16 reference slots for the finalize pass's
// layout-reference draft, so a candidate board can always be finalized.
export const MAX_PRODUCT_REFERENCES = 15;

export type RoomGroup = { unitType: string; roomLabel: string; rows: LibraryRow[] };

// Groups rows into the (unit type, room) buckets a board is built for.
//
// The key is the raw lowercased pair, NOT roomKey() — roomKey normalizes the
// room label a second time, and the two disagree for any label the aliases
// touch. Rows arrive already normalized by source.ts, so this preserves the
// grouping buildBoards has always done; swapping in roomKey here would merge
// rooms that are currently separate.
export function groupRowsByRoom(rows: LibraryRow[]): Map<string, RoomGroup> {
  const roomGroups = new Map<string, RoomGroup>();
  for (const row of rows) {
    const key = `${row.unitType.toLowerCase()}::${row.roomLabel.toLowerCase()}`;
    if (!roomGroups.has(key)) {
      roomGroups.set(key, { unitType: row.unitType, roomLabel: row.roomLabel, rows: [] });
    }
    roomGroups.get(key)!.rows.push(row);
  }
  return roomGroups;
}

// ---------------------------------------------------------------------------
// Declared boards (CustomBoardDef): a board a person created or duplicated
// ---------------------------------------------------------------------------

// The (unit type, room) bucket a declared board belongs to, keyed exactly as
// groupRowsByRoom keys a room — the raw lowercased pair, for the same reason.
export function customScopeKey(unitType: string, roomLabel: string): string {
  return `${unitType.toLowerCase()}::${roomLabel.toLowerCase()}`;
}

// The rows the automatic boards are built from. A declaration with
// `isolateScope` keeps its (unit type, room) rows off every automatic board —
// the room's own boards and the unit-wide lighting boards alike — so they only
// reach the declared boards for that scope. With no isolated declaration this
// returns `rows` itself, untouched.
export function rowsOutsideIsolatedScopes(rows: LibraryRow[], customBoards: CustomBoardDef[]): LibraryRow[] {
  const isolated = new Set(
    customBoards.filter((entry) => entry.isolateScope).map((entry) => customScopeKey(entry.unitType, entry.roomLabel)),
  );
  if (!isolated.size) return rows;
  return rows.filter((row) => !isolated.has(customScopeKey(row.unitType, row.roomLabel)));
}

// ---------------------------------------------------------------------------
// The lighting board: one per unit type, every light fixture in the unit
// ---------------------------------------------------------------------------

// The room label a unit-wide board carries. It is not a room the sheet knows,
// so it never collides with a real room's boards, and it keeps boardIdFor's
// `<unit>-<room>-<kind>` shape: a Penthouse lighting board is
// `penthouse-all-rooms-lighting`.
export const LIGHTING_SCOPE_LABEL = "All Rooms";

// Good/Better/Best: the same tier prefix extractTier reads off an item's name
// (see TIER_PREFIX_PATTERN), used here to split ONE unit's lighting board into
// up to three — one per tier package — when the sheet actually differentiates
// by tier. A fixture tagged for a tier is exclusive to that tier's board; an
// untiered fixture has no alternate to swap in, so it is included on every
// tier's board (each package has to be a complete lighting plan, not a partial
// one). A unit with no tiered fixtures at all still gets one consolidated
// board, exactly as before splitting existed — three identical boards would
// be pure noise, and three times the render cost, for zero difference between
// them.
export const LIGHTING_TIERS = ["good", "better", "best"] as const;
export type LightingTier = (typeof LIGHTING_TIERS)[number];

export const LIGHTING_TIER_LABELS: Record<LightingTier, string> = { good: "Good", better: "Better", best: "Best" };

// The lighting board's roomLabel for a given tier, or the untiered scope when
// tier is omitted. boardIdFor slugifies this, so "All Rooms — Good" mints
// `all-rooms-good` and stays distinct from the untiered `all-rooms`.
export function lightingScopeLabel(tier?: LightingTier): string {
  return tier ? `${LIGHTING_SCOPE_LABEL} — ${LIGHTING_TIER_LABELS[tier]}` : LIGHTING_SCOPE_LABEL;
}

// The tier boards to build for one unit's rows: all three, in order, if the
// unit tags any light fixture with a tier at all; otherwise the single
// untiered board (`[undefined]`). Exported so previewBoards makes the exact
// same call buildBoards does — the two must never disagree on which tier
// boards exist for a unit.
export function lightingTiersFor(unitRows: LibraryRow[]): (LightingTier | undefined)[] {
  const anyTiered = unitRows.some((row) => isLightFixture(row) && Boolean(extractTier(row.itemName).tier));
  return anyTiered ? [...LIGHTING_TIERS] : [undefined];
}

export type UnitGroup = { unitType: string; rows: LibraryRow[] };

export function groupRowsByUnit(rows: LibraryRow[]): Map<string, UnitGroup> {
  const groups = new Map<string, UnitGroup>();
  for (const row of rows) {
    const key = row.unitType.toLowerCase();
    if (!groups.has(key)) groups.set(key, { unitType: row.unitType, rows: [] });
    groups.get(key)!.rows.push(row);
  }
  return groups;
}

export type LightingFixture = { row: LibraryRow; slotId: string; role: string };

// A lighting slot is named after its row, not its position: `light_<rowId>`.
// Position would renumber every later fixture whenever the sheet gains one,
// and the review state (notes, hero pick) is keyed by slot id, so a note left
// on the third fixture would silently move to a different product on the next
// refresh. Row ids are unique within a sheet, and the id only has to be
// unique within the board.
export function lightingSlotId(row: LibraryRow): string {
  return `light_${String(row.rowId).toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

// Every light fixture in a unit, in board order: by kind (ITEM_PRESETS order,
// so chandeliers and pendants lead), then source order within a kind. Each
// fixture's role names its room, since the board spans them all. Substitutes
// are held back exactly as assignSlots holds them back, and returned so the
// caller can report them.
//
// `tier`, when given, narrows to one Good/Better/Best package: a fixture
// tagged for a DIFFERENT tier is left out, and one tagged for no tier at all
// is kept — it has no alternate to swap in for this package, so it belongs on
// every one. Omit `tier` for the untiered, everything-together board.
export function lightingFixtures(
  rows: LibraryRow[],
  pins?: Map<string, SlotPin>,
  tier?: LightingTier,
): { fixtures: LightingFixture[]; substitutes: LibraryRow[] } {
  const substitutes: LibraryRow[] = [];
  const ranked: { row: LibraryRow; rank: number; role: string; order: number }[] = [];
  rows.forEach((row, order) => {
    // A pin is the person's decision, the same override it is everywhere
    // else (assignSlots): it places the row even when isLightFixture's name
    // and cost-code rules miss it — the case that matters, since a fixture
    // in a room with no board of its own (a living room) has no other way
    // onto any board at all — and it overrides the substitute hold-back too.
    const pinned = pins?.get(row.rowId)?.collageType === LIGHTING_TYPE;
    if (!isLightFixture(row) && !pinned) return;
    if (isSubstitute(row) && !pinned) {
      substitutes.push(row);
      return;
    }
    if (tier) {
      const rowTier = extractTier(row.itemName).tier;
      if (rowTier && rowTier !== tier) return;
    }
    const kind = lightingKind(row);
    ranked.push({ row, rank: kind.rank, role: `${row.roomLabel} ${kind.role}`, order });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return {
    fixtures: ranked.map((entry) => ({ row: entry.row, slotId: lightingSlotId(entry.row), role: entry.role })),
    substitutes,
  };
}

type BoardScope = { unitType: string; roomLabel: string; collageType: CollageType };

// Enforce the shared reference cap by trimming extra supporting views first,
// then dropping trailing items if still over.
function enforceReferenceCap(items: BoardItem[], scope: BoardScope, gaps: Gaps): void {
  let totalImages = items.reduce((sum, item) => sum + item.images.length, 0);
  for (const item of items) {
    while (totalImages > MAX_PRODUCT_REFERENCES && item.images.length > 1) {
      item.images.pop();
      totalImages--;
    }
  }
  while (totalImages > MAX_PRODUCT_REFERENCES && items.length) {
    const dropped = items.pop()!;
    totalImages -= dropped.images.length;
    gaps.unfilledSlots.push({
      ...scope,
      slotId: dropped.slotId,
      rowId: dropped.rowId,
      itemName: dropped.name,
      reason: "dropped to stay under the 16-reference cap",
    });
  }
}

// Builds the unit-wide lighting boards and records, in `lightingRowIds`, every
// row they accounted for — placed, imageless, or held back — so the per-room
// pass can leave those rows out of its unmapped and skipped-room reports.
//
// `customById` holds the boards a person declared (see buildBoards). Only a
// declaration of a unit's single, untiered board is honoured here: it builds
// from one imaged fixture instead of `minSlots`, and takes the declared title.
// That applies to that one unit alone, and never to a unit whose lighting is
// split into Good/Better/Best boards — a declaration never retitles a tier
// board or lowers its minimum. (Which fixtures reach the tier boards can still
// change: an isolated declaration takes its scope's rows out of `rows` before
// this runs.) Every id considered here, built or not, goes into `attemptedIds`.
function buildLightingBoards(
  rows: LibraryRow[],
  options: BuildBoardsOptions,
  gaps: Gaps,
  lightingRowIds: Set<string>,
  customById: Map<string, CustomBoardDef> = new Map(),
  attemptedIds: Set<string> = new Set(),
): Board[] {
  const { resolveImages, imagesPerItem = 1, minSlots = 2, pins } = options;
  const boards: Board[] = [];
  for (const unit of groupRowsByUnit(rows).values()) {
    const tiers = lightingTiersFor(unit.rows);
    for (const [tierIndex, tier] of tiers.entries()) {
      const scopeLabel = lightingScopeLabel(tier);
      const scope: BoardScope = { unitType: unit.unitType, roomLabel: scopeLabel, collageType: LIGHTING_TYPE };
      const id = boardIdFor(unit.unitType, scopeLabel, LIGHTING_TYPE);
      attemptedIds.add(id);
      const custom = tier === undefined ? customById.get(id) : undefined;
      const boardMinSlots = custom ? Math.min(minSlots, 1) : minSlots;
      const { fixtures, substitutes } = lightingFixtures(unit.rows, pins, tier);

      // A held-back row is the same substitute whichever tier board is being
      // built (tiering and the substitute rule are independent), so it is
      // reported, and accounted for, only once — on the first pass — rather
      // than once per tier board.
      if (tierIndex === 0) {
        gaps.substituteCandidates?.push(
          ...substitutes.map((row) => ({
            slotId: "light_fixture",
            collageType: LIGHTING_TYPE,
            rowId: row.rowId,
            itemName: row.itemName,
            sku: row.sku,
            unitType: unit.unitType,
            roomLabel: row.roomLabel,
          })),
        );
        for (const row of substitutes) lightingRowIds.add(row.rowId);
      }

      const items: BoardItem[] = [];
      for (const fixture of fixtures) {
        lightingRowIds.add(fixture.row.rowId);
        const images = resolveImages(fixture.row.rowId, fixture.row.sku).slice(0, Math.max(1, imagesPerItem));
        if (!images.length) {
          // The fixture's own room, not the board's scope label: the reviewer
          // collecting the photo needs to know where the fixture is.
          gaps.imagelessItems.push({
            unitType: unit.unitType,
            roomLabel: fixture.row.roomLabel,
            collageType: LIGHTING_TYPE,
            slotId: fixture.slotId,
            rowId: fixture.row.rowId,
            itemName: fixture.row.itemName,
            sku: fixture.row.sku,
          });
          continue;
        }
        const { name, tier: itemTier } = extractTier(fixture.row.itemName);
        const item: BoardItem = {
          slotId: fixture.slotId,
          role: fixture.role,
          required: true,
          rowId: fixture.row.rowId,
          sku: fixture.row.sku,
          brand: extractBrand(name),
          name,
          notes: fixture.row.qty > 1 ? `quantity ${fixture.row.qty}` : "",
          images,
        };
        if (itemTier) item.tier = itemTier;
        items.push(item);
      }

      enforceReferenceCap(items, scope, gaps);

      if (items.length < boardMinSlots) {
        if (items.length) {
          gaps.skippedBoards.push({ ...scope, reason: `only ${items.length} slot(s) filled; minimum is ${boardMinSlots}` });
        }
        continue;
      }

      boards.push({
        id,
        unitType: unit.unitType,
        roomLabel: scopeLabel,
        collageType: LIGHTING_TYPE,
        kindLabel: BOARD_KIND_LABELS[LIGHTING_TYPE],
        title:
          custom?.title?.trim() ||
          `${unit.unitType} ${BOARD_KIND_LABELS[LIGHTING_TYPE]}${tier ? ` — ${LIGHTING_TIER_LABELS[tier]}` : ""}`,
        items,
      });
    }
  }
  return boards;
}

export function buildBoards(rows: LibraryRow[], options: BuildBoardsOptions): { boards: Board[]; gaps: Gaps } {
  const {
    resolveImages,
    imagesPerItem = 1,
    minSlots = 2,
    gaps = emptyGaps(),
    // Tiles have no Smartsheet rows at all (no "tile" cost code exists in this
    // library), so main_tile/accent_tile can never come from assignSlots.
    // These two options are the only source for them: a hand-editable
    // room -> tile-code map (see scripts/autoboard/tile-assignments.json,
    // PROVISIONAL picks only) and the real photo index built by tiles.mjs.
    // Both default to empty so callers that omit them (including existing
    // tests) get identical behavior to before tiles existed: an unfilled-slot
    // gap, never a guess.
    tileAssignments = new Map(),
    tileIndex = new Map(),
    pins,
    // Boards a person declared: created with "+ New Board" or duplicated as an
    // alternate scheme. The CLI passes none, and with none every pass below
    // runs exactly as it did before declared boards existed.
    customBoards,
  } = options;

  const customList = customBoards ? [...customBoards] : [];
  const customById = new Map(customList.map((entry) => [entry.id, entry]));
  const autoRows = rowsOutsideIsolatedScopes(rows, customList);

  const roomGroups = groupRowsByRoom(autoRows);

  // The unit-wide lighting boards go first, so the room pass below knows which
  // rows they already account for: a living-room chandelier is on the unit's
  // lighting board, not an item stranded in a room no board type maps to.
  const lightingRowIds = new Set<string>();
  // Every board id the passes below consider, built or not, so the declared-
  // board pass at the end never builds one of them a second time (and so never
  // reports its conflicts, substitutes and gaps twice).
  const attemptedIds = new Set<string>();
  const boards: Board[] = buildLightingBoards(autoRows, options, gaps, lightingRowIds, customById, attemptedIds);

  // One room board. A declared board (`custom`) skips the tile gate, builds
  // from a single filled slot, and takes the declared title; otherwise this is
  // the room board exactly as it has always been built.
  function buildSingleRoomBoard(
    unitType: string,
    roomLabel: string,
    collageType: CollageType,
    scopeRows: LibraryRow[],
    mappedRowIds: Set<string>,
    heldBackRowIds: Set<string>,
    custom?: CustomBoardDef,
  ): Board | null {
    const { filled, conflicts, substitutes } = assignSlots(scopeRows, collageType, pins);
    gaps.slotConflicts.push(...conflicts.map((conflict) => ({ ...conflict, unitType, roomLabel })));
    gaps.substituteCandidates?.push(...substitutes.map((substitute) => ({ ...substitute, unitType, roomLabel })));
    for (const substitute of substitutes) heldBackRowIds.add(substitute.rowId);

    if (collageType === "bathroom_tile_collage" && !custom) {
      const tileSlots = filled.filter((slot) => TILE_GATE_SLOTS.includes(slot.preset.id)).length;
      if (tileSlots < TILE_GATE_SLOTS.length) {
        if (filled.length) {
          gaps.skippedBoards.push({
            unitType,
            roomLabel,
            collageType,
            reason: `tile board needs all of [${TILE_GATE_SLOTS.join(", ")}]; found ${tileSlots}`,
          });
        }
        return null;
      }
    }

    const items: BoardItem[] = [];
    for (const slot of filled) {
      mappedRowIds.add(slot.row.rowId);
      const images = resolveImages(slot.row.rowId, slot.row.sku).slice(0, Math.max(1, imagesPerItem));
      if (!images.length) {
        gaps.imagelessItems.push({
          unitType,
          roomLabel,
          collageType,
          slotId: slot.preset.id,
          rowId: slot.row.rowId,
          itemName: slot.row.itemName,
          sku: slot.row.sku,
        });
        continue;
      }
      const { name, tier } = extractTier(slot.row.itemName);
      const item: BoardItem = {
        slotId: slot.preset.id,
        role: slot.preset.role,
        // CollageItemInput types `required` as optional; every ITEM_PRESETS
        // entry sets it. The assertion is erased at runtime, so this writes
        // the preset's own value unchanged — `?? false` would not.
        required: slot.preset.required!,
        rowId: slot.row.rowId,
        sku: slot.row.sku,
        brand: extractBrand(name),
        name,
        notes: slot.row.qty > 1 ? `quantity ${slot.row.qty}` : "",
        images,
      };
      if (tier) item.tier = tier;
      items.push(item);
    }

    if (collageType === "bathroom_fixture_collage") {
      const assignment = tileAssignments.get(roomKey(unitType, roomLabel));
      for (const [slotId, codeField] of [["main_tile", "mainTile"], ["accent_tile", "accentTile"]] as const) {
        const preset = (ITEM_PRESETS[collageType] ?? []).find((entry) => entry.id === slotId);
        if (!preset) continue;
        // A library that carries its tiles as real rows (see
        // scripts/autoboard/projects/) has already filled this slot through
        // assignSlots; adding the assignment's tile on top would put two
        // items on the same slot id and the app's validator rejects that.
        if (items.some((item) => item.slotId === slotId)) continue;
        const code = assignment?.[codeField];
        // No push here for a missing assignment — the generic unfilled-slot
        // loop below already reports every preset absent from `items`,
        // required or not (see e.g. light_fixture), so adding one here
        // would just duplicate that line with different wording.
        if (!code) continue;
        const tile = resolveTileCode(tileIndex, code);
        if (!tile) {
          gaps.imagelessItems.push({
            unitType,
            roomLabel,
            collageType,
            slotId,
            rowId: null,
            itemName: `tile code "${code}"`,
            sku: code,
          });
          continue;
        }
        items.push({
          slotId,
          role: preset.role,
          required: preset.required!,
          rowId: null,
          sku: tile.code,
          brand: "Elm Surfaces",
          name: tile.materialName,
          notes: "",
          // Bookkeeping for the human reviewer, not a model-facing instruction —
          // kept off item.notes so it never reaches buildGenerationPrompt (see
          // variants.mjs boardPayload, which sends only notes).
          provenance:
            "Wieland Selections Book v4 tile schedule — approved direction, quote-pending (release status HOLD). See scripts/autoboard/tile-assignments.json.",
          images: [tile.filePath],
        });
      }
    }

    enforceReferenceCap(items, { unitType, roomLabel, collageType }, gaps);

    const presets = ITEM_PRESETS[collageType] ?? [];
    const filledIds = new Set(items.map((item) => item.slotId));
    for (const preset of presets) {
      if (!filledIds.has(preset.id)) {
        gaps.unfilledSlots.push({
          unitType,
          roomLabel,
          collageType,
          slotId: preset.id,
          reason: "no library item matched this slot",
        });
      }
    }

    const boardMinSlots = custom ? Math.min(minSlots, 1) : minSlots;
    if (items.length < boardMinSlots) {
      if (items.length) {
        gaps.skippedBoards.push({
          unitType,
          roomLabel,
          collageType,
          reason: `only ${items.length} slot(s) filled; minimum is ${boardMinSlots}`,
        });
      }
      return null;
    }

    return {
      id: boardIdFor(unitType, roomLabel, collageType),
      unitType,
      roomLabel,
      collageType,
      kindLabel: BOARD_KIND_LABELS[collageType],
      title: custom?.title?.trim() || `${unitType} ${roomLabel} ${BOARD_KIND_LABELS[collageType]}`,
      items,
    };
  }

  // A declared lighting board that is not one of the unit-wide boards above:
  // an alternate scheme ("All Rooms — Alt 1"; validateCustomBoard refuses a
  // real room). It takes every fixture in its own scope, untiered, and builds
  // from one imaged fixture.
  function buildScopeLightingBoard(
    custom: CustomBoardDef,
    scopeRows: LibraryRow[],
    mappedRowIds: Set<string>,
    heldBackRowIds: Set<string>,
  ): Board | null {
    const scope: BoardScope = { unitType: custom.unitType, roomLabel: custom.roomLabel, collageType: LIGHTING_TYPE };
    const { fixtures, substitutes } = lightingFixtures(scopeRows, pins);
    gaps.substituteCandidates?.push(
      ...substitutes.map((row) => ({
        slotId: "light_fixture",
        collageType: LIGHTING_TYPE,
        rowId: row.rowId,
        itemName: row.itemName,
        sku: row.sku,
        unitType: custom.unitType,
        roomLabel: row.roomLabel,
      })),
    );
    for (const row of substitutes) heldBackRowIds.add(row.rowId);

    const items: BoardItem[] = [];
    for (const fixture of fixtures) {
      mappedRowIds.add(fixture.row.rowId);
      const images = resolveImages(fixture.row.rowId, fixture.row.sku).slice(0, Math.max(1, imagesPerItem));
      if (!images.length) {
        gaps.imagelessItems.push({
          unitType: custom.unitType,
          roomLabel: fixture.row.roomLabel,
          collageType: LIGHTING_TYPE,
          slotId: fixture.slotId,
          rowId: fixture.row.rowId,
          itemName: fixture.row.itemName,
          sku: fixture.row.sku,
        });
        continue;
      }
      const { name, tier: itemTier } = extractTier(fixture.row.itemName);
      const item: BoardItem = {
        slotId: fixture.slotId,
        role: fixture.role,
        required: true,
        rowId: fixture.row.rowId,
        sku: fixture.row.sku,
        brand: extractBrand(name),
        name,
        notes: fixture.row.qty > 1 ? `quantity ${fixture.row.qty}` : "",
        images,
      };
      if (itemTier) item.tier = itemTier;
      items.push(item);
    }

    enforceReferenceCap(items, scope, gaps);

    const boardMinSlots = Math.min(minSlots, 1);
    if (items.length < boardMinSlots) return null;

    const defaultTitle =
      custom.roomLabel === LIGHTING_SCOPE_LABEL
        ? `${custom.unitType} ${BOARD_KIND_LABELS[LIGHTING_TYPE]}`
        : `${custom.unitType} ${custom.roomLabel} ${BOARD_KIND_LABELS[LIGHTING_TYPE]}`;
    return {
      id: custom.id,
      unitType: custom.unitType,
      roomLabel: custom.roomLabel,
      collageType: LIGHTING_TYPE,
      kindLabel: BOARD_KIND_LABELS[LIGHTING_TYPE],
      title: custom.title?.trim() || defaultTitle,
      items,
    };
  }

  for (const group of roomGroups.values()) {
    const boardTypes = boardTypesForRoom(group.roomLabel);
    if (!boardTypes.length) {
      const stranded = group.rows.filter((row) => !lightingRowIds.has(row.rowId));
      if (stranded.length) {
        gaps.skippedRooms.push({
          unitType: group.unitType,
          roomLabel: group.roomLabel,
          itemCount: stranded.length,
          reason: "no board type maps to this room",
        });
      }
      continue;
    }

    const mappedRowIds = new Set<string>();
    // Held back from a slot on at least one of this room's boards. Reported as
    // a substitute below, so the unmapped sweep at the end of this loop leaves
    // it alone and no row appears in two sections of gaps.md.
    const heldBackRowIds = new Set<string>();
    for (const collageType of boardTypes) {
      const id = boardIdFor(group.unitType, group.roomLabel, collageType);
      attemptedIds.add(id);
      const built = buildSingleRoomBoard(
        group.unitType,
        group.roomLabel,
        collageType,
        group.rows,
        mappedRowIds,
        heldBackRowIds,
        customById.get(id),
      );
      if (built) boards.push(built);
    }

    for (const row of group.rows) {
      if (!mappedRowIds.has(row.rowId) && !heldBackRowIds.has(row.rowId) && !lightingRowIds.has(row.rowId)) {
        gaps.unmappedItems.push({
          unitType: group.unitType,
          roomLabel: group.roomLabel,
          rowId: row.rowId,
          itemName: row.itemName,
          sku: row.sku,
          costCode: row.costCode,
        });
      }
    }
  }

  // Declared boards the passes above never reached: a board for a scope with
  // no rows yet (a fresh "+ New Board"), or an isolated alternate scheme whose
  // rows were kept off the automatic boards. A scope's boards share one
  // mapped/held-back set, exactly as one room's boards do above, so a row
  // placed on either is not reported unmapped by the other.
  for (const scope of pendingCustomScopes(customList, attemptedIds, autoRows).values()) {
    const scopeRows = rows.filter((row) => customScopeKey(row.unitType, row.roomLabel) === scope.key);
    const mappedRowIds = new Set<string>();
    const heldBackRowIds = new Set<string>();
    for (const custom of scope.customs) {
      const built =
        custom.collageType === LIGHTING_TYPE
          ? buildScopeLightingBoard(custom, scopeRows, mappedRowIds, heldBackRowIds)
          : buildSingleRoomBoard(custom.unitType, custom.roomLabel, custom.collageType, scopeRows, mappedRowIds, heldBackRowIds, custom);
      if (built) boards.push(built);
    }
    // An isolated scope's rows reach no automatic board, so this is the only
    // place a row of theirs that no declared board placed can be reported.
    if (!scope.isolated) continue;
    for (const row of scopeRows) {
      if (!mappedRowIds.has(row.rowId) && !heldBackRowIds.has(row.rowId)) {
        gaps.unmappedItems.push({
          unitType: scope.unitType,
          roomLabel: scope.roomLabel,
          rowId: row.rowId,
          itemName: row.itemName,
          sku: row.sku,
          costCode: row.costCode,
        });
      }
    }
  }

  boards.sort((a, b) => a.id.localeCompare(b.id));
  return { boards, gaps };
}

export type PendingCustomScope = {
  key: string;
  unitType: string;
  roomLabel: string;
  isolated: boolean;
  customs: CustomBoardDef[];
};

// The declared boards a build or preview still has to make after its automatic
// passes, grouped by (unit type, room) scope in declaration order. Shared by
// buildBoards and previewBoards so the two agree on which declared boards
// exist. Left out:
// - a board the automatic passes already considered (`attemptedIds`), whether
//   or not it was built — it has been honoured there;
// - a repeated id;
// - the unit's own untiered lighting board (`<unit>-all-rooms-lighting`) when
//   that unit's lighting is split into Good/Better/Best boards. Those three
//   ARE its lighting boards; the declaration adds no fourth, untiered one.
export function pendingCustomScopes(
  customList: CustomBoardDef[],
  attemptedIds: Set<string>,
  autoRows: LibraryRow[],
): Map<string, PendingCustomScope> {
  const isolatedKeys = new Set(
    customList.filter((entry) => entry.isolateScope).map((entry) => customScopeKey(entry.unitType, entry.roomLabel)),
  );
  const autoUnits = groupRowsByUnit(autoRows);
  const seen = new Set<string>();
  const scopes = new Map<string, PendingCustomScope>();
  for (const custom of customList) {
    if (attemptedIds.has(custom.id) || seen.has(custom.id)) continue;
    seen.add(custom.id);
    if (custom.collageType === LIGHTING_TYPE && custom.id === boardIdFor(custom.unitType, LIGHTING_SCOPE_LABEL, LIGHTING_TYPE)) {
      const unitRows = autoUnits.get(custom.unitType.toLowerCase())?.rows ?? [];
      if (lightingTiersFor(unitRows)[0] !== undefined) continue;
    }
    const key = customScopeKey(custom.unitType, custom.roomLabel);
    if (!scopes.has(key)) {
      scopes.set(key, {
        key,
        unitType: custom.unitType,
        roomLabel: custom.roomLabel,
        isolated: isolatedKeys.has(key),
        customs: [],
      });
    }
    scopes.get(key)!.customs.push(custom);
  }
  return scopes;
}

// Twin-unit room merging: some rooms in one unit type have selections
// identical to a room in another unit type, and the client wants a single
// board (labeled with both rooms) instead of two near-duplicate boards.
// Pure function — no I/O, no mutation of gaps beyond the passed-in object.
export type MergeRule = { keep: string; merge: string[] };

export function applyBoardMerges(boards: Board[], gaps: Gaps, merges?: MergeRule[]): Board[] {
  if (!merges || !merges.length) return boards;

  const boardsByKey = new Map<string, Board[]>();
  for (const board of boards) {
    const key = roomKey(board.unitType, board.roomLabel);
    if (!boardsByKey.has(key)) boardsByKey.set(key, []);
    boardsByKey.get(key)!.push(board);
  }

  const capitalize = (word: string) => (word ? word[0].toUpperCase() + word.slice(1) : word);

  function displayLabel(mergeKey: string, mergeBoard: Board | undefined): string {
    if (mergeBoard) return `${mergeBoard.unitType} ${mergeBoard.roomLabel}`;
    const [unit, room] = mergeKey.split("::");
    return `${unit.split(" ").map(capitalize).join(" ")} ${room.split(" ").map(capitalize).join(" ")}`;
  }

  const toRemove = new Set<string>();

  for (const rule of merges) {
    const keepBoards = boardsByKey.get(rule.keep) ?? [];
    const keepByType = new Map(keepBoards.map((board) => [board.collageType, board]));

    for (const mergeKey of rule.merge) {
      const mergeBoardsForKey = boardsByKey.get(mergeKey) ?? [];
      const mergeByType = new Map(mergeBoardsForKey.map((board) => [board.collageType, board]));

      for (const [collageType, keptBoard] of keepByType) {
        const mergeBoard = mergeByType.get(collageType);
        const alias = displayLabel(mergeKey, mergeBoard);
        keptBoard.aliases = keptBoard.aliases ? [...keptBoard.aliases, alias] : [alias];
        if (mergeBoard) {
          toRemove.add(mergeBoard.id);
          gaps.mergedBoards.push({
            unitType: mergeBoard.unitType,
            roomLabel: mergeBoard.roomLabel,
            collageType,
            mergedInto: keptBoard.id,
          });
        }
      }

      for (const [collageType, mergeBoard] of mergeByType) {
        if (!keepByType.has(collageType)) {
          gaps.mergedBoards.push({
            unitType: mergeBoard.unitType,
            roomLabel: mergeBoard.roomLabel,
            collageType,
            mergedInto: null,
            reason: `kept room has no ${collageType} board`,
          });
        }
      }
    }
  }

  for (const board of boards) {
    if (board.aliases && board.aliases.length) {
      const aliasPart = board.aliases.map((alias) => `/ ${alias}`).join(" ");
      board.title = `${board.unitType} ${board.roomLabel} ${aliasPart} ${board.kindLabel}`;
    }
  }

  return boards.filter((board) => !toRemove.has(board.id));
}
