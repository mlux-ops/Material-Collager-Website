// What the sheet's rows map to, BEFORE any reference photo exists.
//
// buildBoards cannot run without images: an item whose resolver returns nothing
// is recorded as a gap and dropped, so a board built from a freshly-read sheet
// would come back empty. The web flow therefore has a step the CLI never
// needed — read the sheet, see what each slot matched, then go gather photos
// for exactly those rows. That is this module.
//
// It runs the SAME rules as buildBoards (groupRowsByRoom -> boardTypesForRoom ->
// assignSlots) and mints ids with the same boardIdFor, so a preview's board and
// the board finally built from it are the same board. Nothing here decides
// anything buildBoards would decide differently; it just stops before images.

import { ITEM_PRESETS } from "../collage.ts";
import {
  BOARD_KIND_LABELS,
  LIGHTING_SCOPE_LABEL,
  LIGHTING_TIER_LABELS,
  assignSlots,
  boardIdFor,
  boardTypesForRoom,
  customScopeKey,
  extractBrand,
  extractTier,
  groupRowsByRoom,
  groupRowsByUnit,
  lightingFixtures,
  lightingScopeLabel,
  lightingTiersFor,
  pendingCustomScopes,
  rowsOutsideIsolatedScopes,
  type LightingFixture,
} from "./match.ts";
import type {
  CollageType,
  CustomBoardDef,
  LibraryRow,
  SlotCandidateSummary,
  SlotConflict,
  SlotPin,
  SubstituteRecord,
} from "./types.ts";

export type { SlotCandidateSummary };

export type PreviewSlot = {
  slotId: string;
  role: string;
  required: boolean;
  rowId: string;
  itemName: string;
  name: string;
  brand: string;
  sku: string;
  qty: number;
  reference: string;
  tier?: string;
  /** Set when a person pinned this row to this slot (see SlotPin). */
  pinned?: boolean;
  /** Competing alternate rows and held-back substitute rows for 1-click swapping. */
  candidates?: SlotCandidateSummary[];
};

export type PreviewUnfilledSlot = {
  slotId: string;
  role: string;
  required: boolean;
  /** Held-back substitute rows matching this unfilled slot, available for 1-click pinning. */
  candidates?: SlotCandidateSummary[];
};

export type PreviewOptions = {
  pins?: Map<string, SlotPin>;
  customBoards?: Iterable<CustomBoardDef>;
};

export type PreviewBoard = {
  id: string;
  unitType: string;
  roomLabel: string;
  collageType: CollageType;
  kindLabel: string;
  title: string;
  slots: PreviewSlot[];
  unfilledSlots: PreviewUnfilledSlot[];
  /** Set when a person declared this board (see CustomBoardDef). */
  custom?: boolean;
};

export type RoomScope = { unitType: string; roomLabel: string };

export type BoardsPreview = {
  boards: PreviewBoard[];
  rooms: RoomScope[];
  substitutes: (SubstituteRecord & RoomScope)[];
  conflicts: (SlotConflict & RoomScope)[];
  unmapped: (RoomScope & { rowId: string; itemName: string; sku: string; costCode: string })[];
  skippedRooms: (RoomScope & { itemCount: number })[];
  /**
   * The rows behind skippedRooms' counts, individually — so one can be pinned
   * to the lighting board (a fixture in a room with no board of its own is
   * otherwise invisible here, only counted) or removed.
   */
  skippedRoomItems: (RoomScope & { rowId: string; itemName: string; sku: string; costCode: string })[];
};

function lightingPreviewSlot(fixture: LightingFixture, pins: Map<string, SlotPin> | undefined): PreviewSlot {
  const { name, tier: itemTier } = extractTier(fixture.row.itemName);
  const entry: PreviewSlot = {
    slotId: fixture.slotId,
    role: fixture.role,
    required: true,
    rowId: fixture.row.rowId,
    itemName: fixture.row.itemName,
    name,
    brand: extractBrand(name),
    sku: fixture.row.sku,
    qty: fixture.row.qty,
    reference: fixture.row.reference,
  };
  if (itemTier) entry.tier = itemTier;
  if (pins?.get(fixture.row.rowId)?.collageType === "lighting_collage") entry.pinned = true;
  return entry;
}

export function previewBoards(rows: LibraryRow[], options: PreviewOptions = {}): BoardsPreview {
  const { pins, customBoards } = options;
  // Declared boards, exactly as buildBoards reads them: the same isolation, the
  // same ids, and the same pendingCustomScopes, so the two agree on which
  // declared boards exist. With none passed, `autoRows` is `rows` itself.
  const customList = customBoards ? [...customBoards] : [];
  const customById = new Map(customList.map((entry) => [entry.id, entry]));
  const autoRows = rowsOutsideIsolatedScopes(rows, customList);
  const attemptedIds = new Set<string>();

  const preview: BoardsPreview = {
    boards: [],
    rooms: [],
    substitutes: [],
    conflicts: [],
    unmapped: [],
    skippedRooms: [],
    skippedRoomItems: [],
  };

  // One room board's preview. `custom` marks a declared board and takes its
  // title; the slots are assigned exactly as for any other board.
  function buildRoomPreviewBoard(
    scope: RoomScope,
    collageType: CollageType,
    scopeRows: LibraryRow[],
    mappedRowIds: Set<string>,
    heldBackRowIds: Set<string>,
    custom?: CustomBoardDef,
  ): PreviewBoard {
    const { filled, conflicts, substitutes } = assignSlots(scopeRows, collageType, pins);
    preview.conflicts.push(...conflicts.map((conflict) => ({ ...conflict, ...scope })));
    preview.substitutes.push(...substitutes.map((substitute) => ({ ...substitute, ...scope })));
    for (const substitute of substitutes) heldBackRowIds.add(substitute.rowId);

    // A slot's competition, for a one-click swap: the rows it beat (its
    // alternates) and the substitutes held back from it. Neither changes who
    // won; pinning one is the decision (swapSlotWinnerPins in row-edits.ts).
    const subsBySlot = new Map<string, SubstituteRecord[]>();
    for (const sub of substitutes) {
      if (!subsBySlot.has(sub.slotId)) subsBySlot.set(sub.slotId, []);
      subsBySlot.get(sub.slotId)!.push(sub);
    }
    const substituteCandidates = (slotId: string): SlotCandidateSummary[] =>
      (subsBySlot.get(slotId) ?? []).map((sub) => ({
        rowId: sub.rowId,
        itemName: sub.itemName,
        sku: sub.sku,
        kind: "substitute" as const,
      }));

    const slots: PreviewSlot[] = [];
    for (const slot of filled) {
      mappedRowIds.add(slot.row.rowId);
      const { name, tier } = extractTier(slot.row.itemName);
      const entry: PreviewSlot = {
        slotId: slot.preset.id,
        role: slot.preset.role,
        required: slot.preset.required!,
        rowId: slot.row.rowId,
        itemName: slot.row.itemName,
        name,
        brand: extractBrand(name),
        sku: slot.row.sku,
        qty: slot.row.qty,
        reference: slot.row.reference,
      };
      if (tier) entry.tier = tier;
      const pin = pins?.get(slot.row.rowId);
      if (pin && pin.collageType === collageType && pin.slotId === slot.preset.id) entry.pinned = true;
      const candidates: SlotCandidateSummary[] = [
        ...slot.alternates.map((alt) => ({
          rowId: alt.rowId,
          itemName: alt.itemName,
          sku: alt.sku,
          kind: "alternate" as const,
        })),
        ...substituteCandidates(slot.preset.id),
      ];
      if (candidates.length) entry.candidates = candidates;
      slots.push(entry);
    }

    // Unlike buildBoards, an empty board is kept rather than dropped: the
    // point of a preview is to show that a room produced nothing, and the
    // minSlots / tile-gate decisions belong to the build, once photos exist.
    const filledIds = new Set(slots.map((entry) => entry.slotId));
    return {
      id: boardIdFor(scope.unitType, scope.roomLabel, collageType),
      ...scope,
      collageType,
      kindLabel: BOARD_KIND_LABELS[collageType],
      title: custom?.title?.trim() || `${scope.unitType} ${scope.roomLabel} ${BOARD_KIND_LABELS[collageType]}`,
      slots,
      unfilledSlots: (ITEM_PRESETS[collageType] ?? [])
        .filter((preset) => !filledIds.has(preset.id))
        .map((preset) => {
          const unfilled: PreviewUnfilledSlot = { slotId: preset.id, role: preset.role, required: preset.required! };
          const candidates = substituteCandidates(preset.id);
          if (candidates.length) unfilled.candidates = candidates;
          return unfilled;
        }),
      ...(custom ? { custom: true } : {}),
    };
  }

  // The unit-wide lighting boards, first, for the same reason buildBoards
  // builds them first: the room pass leaves the rows they account for out of
  // its unmapped and skipped-room reports. A lighting preview with no fixture
  // at all is omitted rather than shown empty — unlike a room board, whose
  // empty preview says something about that room, an empty lighting board
  // would repeat for every unit type in the sheet. lightingTiersFor decides,
  // for each unit, whether it gets one consolidated board or three
  // Good/Better/Best ones — the exact same decision buildBoards makes, from
  // the exact same function.
  //
  // The one empty lighting board shown is a unit's untiered board that a
  // person declared: a declared board is shown even before it has anything on
  // it. As in buildBoards, a declaration never retitles a tier board (an
  // isolated one can still take its scope's fixtures off them).
  const lightingRowIds = new Set<string>();
  for (const unit of groupRowsByUnit(autoRows).values()) {
    const tiers = lightingTiersFor(unit.rows);
    for (const [tierIndex, tier] of tiers.entries()) {
      const { fixtures, substitutes } = lightingFixtures(unit.rows, pins, tier);
      // A held-back row is the same substitute regardless of which tier board
      // is being previewed, so it is reported only once, on the first pass.
      if (tierIndex === 0) {
        preview.substitutes.push(
          ...substitutes.map((row) => ({
            slotId: "light_fixture",
            collageType: "lighting_collage" as CollageType,
            rowId: row.rowId,
            itemName: row.itemName,
            sku: row.sku,
            unitType: unit.unitType,
            roomLabel: row.roomLabel,
          })),
        );
        for (const row of substitutes) lightingRowIds.add(row.rowId);
      }
      const scopeLabel = lightingScopeLabel(tier);
      const id = boardIdFor(unit.unitType, scopeLabel, "lighting_collage");
      attemptedIds.add(id);
      const custom = tier === undefined ? customById.get(id) : undefined;
      if (!fixtures.length && !custom) continue;

      const scope: RoomScope = { unitType: unit.unitType, roomLabel: scopeLabel };
      preview.rooms.push(scope);
      const slots: PreviewSlot[] = fixtures.map((fixture) => {
        lightingRowIds.add(fixture.row.rowId);
        return lightingPreviewSlot(fixture, pins);
      });
      preview.boards.push({
        id,
        ...scope,
        collageType: "lighting_collage",
        kindLabel: BOARD_KIND_LABELS.lighting_collage,
        title:
          custom?.title?.trim() ||
          `${unit.unitType} ${BOARD_KIND_LABELS.lighting_collage}${tier ? ` — ${LIGHTING_TIER_LABELS[tier]}` : ""}`,
        slots,
        // Every fixture found is on the board; there is no roster left unfilled.
        unfilledSlots: [],
        ...(custom ? { custom: true } : {}),
      });
    }
  }

  for (const group of groupRowsByRoom(autoRows).values()) {
    const scope: RoomScope = { unitType: group.unitType, roomLabel: group.roomLabel };
    const boardTypes = boardTypesForRoom(group.roomLabel);
    if (!boardTypes.length) {
      const stranded = group.rows.filter((row) => !lightingRowIds.has(row.rowId));
      if (stranded.length) {
        preview.skippedRooms.push({ ...scope, itemCount: stranded.length });
        preview.skippedRoomItems.push(
          ...stranded.map((row) => ({ ...scope, rowId: row.rowId, itemName: row.itemName, sku: row.sku, costCode: row.costCode })),
        );
      }
      continue;
    }
    preview.rooms.push(scope);

    const mappedRowIds = new Set<string>();
    const heldBackRowIds = new Set<string>();

    for (const collageType of boardTypes) {
      const id = boardIdFor(group.unitType, group.roomLabel, collageType);
      attemptedIds.add(id);
      preview.boards.push(buildRoomPreviewBoard(scope, collageType, group.rows, mappedRowIds, heldBackRowIds, customById.get(id)));
    }

    for (const row of group.rows) {
      if (!mappedRowIds.has(row.rowId) && !heldBackRowIds.has(row.rowId) && !lightingRowIds.has(row.rowId)) {
        preview.unmapped.push({
          ...scope,
          rowId: row.rowId,
          itemName: row.itemName,
          sku: row.sku,
          costCode: row.costCode,
        });
      }
    }
  }

  // Declared boards the passes above never reached — the same set, in the same
  // scopes, that buildBoards materializes at the end. Shown even when empty: a
  // board a person just created has nothing on it yet.
  const recordedRooms = new Set(preview.rooms.map((scope) => customScopeKey(scope.unitType, scope.roomLabel)));
  for (const pending of pendingCustomScopes(customList, attemptedIds, autoRows).values()) {
    const scope: RoomScope = { unitType: pending.unitType, roomLabel: pending.roomLabel };
    if (!recordedRooms.has(pending.key)) {
      recordedRooms.add(pending.key);
      preview.rooms.push(scope);
    }
    const scopeRows = rows.filter((row) => customScopeKey(row.unitType, row.roomLabel) === pending.key);
    const mappedRowIds = new Set<string>();
    const heldBackRowIds = new Set<string>();
    for (const custom of pending.customs) {
      if (custom.collageType !== "lighting_collage") {
        preview.boards.push(
          buildRoomPreviewBoard(
            { unitType: custom.unitType, roomLabel: custom.roomLabel },
            custom.collageType,
            scopeRows,
            mappedRowIds,
            heldBackRowIds,
            custom,
          ),
        );
        continue;
      }
      const { fixtures, substitutes } = lightingFixtures(scopeRows, pins);
      preview.substitutes.push(
        ...substitutes.map((row) => ({
          slotId: "light_fixture",
          collageType: "lighting_collage" as CollageType,
          rowId: row.rowId,
          itemName: row.itemName,
          sku: row.sku,
          unitType: custom.unitType,
          roomLabel: row.roomLabel,
        })),
      );
      for (const row of substitutes) heldBackRowIds.add(row.rowId);
      const slots = fixtures.map((fixture) => {
        mappedRowIds.add(fixture.row.rowId);
        return lightingPreviewSlot(fixture, pins);
      });
      const defaultTitle =
        custom.roomLabel === LIGHTING_SCOPE_LABEL
          ? `${custom.unitType} ${BOARD_KIND_LABELS.lighting_collage}`
          : `${custom.unitType} ${custom.roomLabel} ${BOARD_KIND_LABELS.lighting_collage}`;
      preview.boards.push({
        id: custom.id,
        unitType: custom.unitType,
        roomLabel: custom.roomLabel,
        collageType: "lighting_collage",
        kindLabel: BOARD_KIND_LABELS.lighting_collage,
        title: custom.title?.trim() || defaultTitle,
        slots,
        unfilledSlots: [],
        custom: true,
      });
    }
    // An isolated scope's rows reach no automatic board, so this is the only
    // place a row of theirs that no declared board placed can be listed.
    if (!pending.isolated) continue;
    for (const row of scopeRows) {
      if (!mappedRowIds.has(row.rowId) && !heldBackRowIds.has(row.rowId)) {
        preview.unmapped.push({
          ...scope,
          rowId: row.rowId,
          itemName: row.itemName,
          sku: row.sku,
          costCode: row.costCode,
        });
      }
    }
  }

  preview.boards.sort((a, b) => a.id.localeCompare(b.id));
  return preview;
}

// The distinct values a person picks from when narrowing a sheet to the
// subsection they want a board for. Counted over the rows as read, so a unit
// type with no board-mapped room still shows up — with a count that explains
// why choosing it yields nothing.
//
// Values that differ only in case are one facet, shown in the casing first
// read, because filterRows matches them case-insensitively: two entries that
// select the same rows would only look like two choices.
export type SheetFacets = {
  unitTypes: { value: string; rowCount: number }[];
  rooms: { value: string; rowCount: number; unitTypes: string[] }[];
};

export function sheetFacets(rows: LibraryRow[]): SheetFacets {
  const unitTypes = new Map<string, { value: string; rowCount: number }>();
  const rooms = new Map<string, { value: string; rowCount: number; unitTypes: Map<string, string> }>();
  for (const row of rows) {
    const unitKey = row.unitType.toLowerCase();
    const unit = unitTypes.get(unitKey) ?? { value: row.unitType, rowCount: 0 };
    unit.rowCount += 1;
    unitTypes.set(unitKey, unit);

    const roomKeyLower = row.roomLabel.toLowerCase();
    const room = rooms.get(roomKeyLower) ?? { value: row.roomLabel, rowCount: 0, unitTypes: new Map<string, string>() };
    room.rowCount += 1;
    if (!room.unitTypes.has(unitKey)) room.unitTypes.set(unitKey, unit.value);
    rooms.set(roomKeyLower, room);
  }
  const byValue = (a: { value: string }, b: { value: string }) => a.value.localeCompare(b.value);
  return {
    unitTypes: [...unitTypes.values()].sort(byValue),
    rooms: [...rooms.values()]
      .map((entry) => ({
        value: entry.value,
        rowCount: entry.rowCount,
        unitTypes: [...entry.unitTypes.values()].sort(),
      }))
      .sort(byValue),
  };
}

export type SubsectionFilter = { unitTypes?: string[]; rooms?: string[] };

// Empty or absent means "everything", so a project built with no filter is the
// whole sheet rather than nothing.
export function filterRows(rows: LibraryRow[], filter: SubsectionFilter): LibraryRow[] {
  const unitTypes = new Set((filter.unitTypes ?? []).map((value) => value.toLowerCase()));
  const rooms = new Set((filter.rooms ?? []).map((value) => value.toLowerCase()));
  return rows.filter((row) => {
    if (unitTypes.size && !unitTypes.has(row.unitType.toLowerCase())) return false;
    if (rooms.size && !rooms.has(row.roomLabel.toLowerCase())) return false;
    return true;
  });
}

export type ProposalFilterOptions = {
  collageTypes?: CollageType[];
  hideEmpty?: boolean;
  minFilledSlots?: number;
  search?: string;
};

/**
 * Narrows proposed boards before or after project creation without mutating
 * the underlying slot rules. Used both by the Smartsheet staging dialog and by
 * the project board grid filter bar.
 */
export function filterProposedBoards(boards: PreviewBoard[], options: ProposalFilterOptions = {}): PreviewBoard[] {
  const allowedTypes = options.collageTypes?.length ? new Set(options.collageTypes) : null;
  const minSlots = Math.max(options.hideEmpty ? 1 : 0, options.minFilledSlots ?? 0);
  const query = options.search?.trim().toLowerCase() ?? "";

  return boards.filter((board) => {
    if (allowedTypes && !allowedTypes.has(board.collageType)) return false;
    if (board.slots.length < minSlots) return false;
    if (query) {
      const haystack = [
        board.title,
        board.unitType,
        board.roomLabel,
        board.kindLabel,
        ...board.slots.map((slot) => `${slot.brand} ${slot.name} ${slot.sku} ${slot.slotId}`),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export type ProposalSummary = {
  total: number;
  viable: number;
  partial: number;
  empty: number;
  byType: Partial<Record<CollageType, number>>;
};

export function summarizeProposals(boards: PreviewBoard[]): ProposalSummary {
  const byType: Partial<Record<CollageType, number>> = {};
  let viable = 0;
  let partial = 0;
  let empty = 0;
  for (const board of boards) {
    byType[board.collageType] = (byType[board.collageType] ?? 0) + 1;
    if (board.slots.length >= 2) viable += 1;
    else if (board.slots.length === 1) partial += 1;
    else empty += 1;
  }
  return { total: boards.length, viable, partial, empty, byType };
}
