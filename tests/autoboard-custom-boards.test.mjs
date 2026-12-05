// Declared boards (CustomBoardDef) and a person's row edits, on top of the
// automatic boards: created and duplicated boards, row overrides, board titles,
// and the one-click slot swap.
//
// The automatic boards are the CLI's boards too, so the first test pins them to
// what HEAD produced before declared boards existed: with none declared, every
// board, slot and gap is unchanged.
//
// Runs against app/lib/autoboard directly (the shared core), the way the web
// review board imports it.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LIGHTING_SCOPE_LABEL,
  boardIdFor,
  buildBoards,
  lightingTiersFor,
} from "../app/lib/autoboard/match.ts";
import { previewBoards } from "../app/lib/autoboard/preview.ts";
import {
  applyBoardTitles,
  applyRowEdits,
  emptyRowEdits,
  excludeBoards,
  manualRow,
  swapSlotWinnerPins,
  validateCustomBoard,
  validateRowOverride,
} from "../app/lib/autoboard/row-edits.ts";
import { emptyGaps } from "../app/lib/autoboard/source.ts";

function row(overrides) {
  return {
    rowId: "1",
    status: "",
    unitType: "Penthouse",
    roomLabel: "Kitchen",
    roomOriginal: "Kitchen",
    costCode: "",
    itemName: "Item",
    sku: "",
    qty: 1,
    reference: "",
    ...overrides,
  };
}
const inRoom = (unitType, roomLabel) => (overrides) => row({ unitType, roomLabel, roomOriginal: roomLabel, ...overrides });
const phKitchen = inRoom("Penthouse", "Kitchen");
const phBath = inRoom("Penthouse", "Bath 2");
const phLiving = inRoom("Penthouse", "Living Room");
const sxKitchen = inRoom("Simplex", "Kitchen");
const sxPrimary = inRoom("Simplex", "Primary Bath");
const sxPowder = inRoom("Simplex", "Powder Room");

// Two unit types: Penthouse's lighting is untiered, Simplex's is split into
// Good/Better/Best by the sheet's tier tags. Conflicts, a substitute, an
// imageless row, an unmapped row and a room with no board of its own.
const FIXTURE = [
  phKitchen({ rowId: "p1", itemName: "Walnut Cabinet Door Sample", costCode: "12 30 Casework M", sku: "WAL-1" }),
  phKitchen({ rowId: "p2", itemName: "Calacatta Quartz Countertop", costCode: "12 36 Countertops M", sku: "CQ-2" }),
  phKitchen({ rowId: "p3", itemName: "Silestone Quartz Countertop", costCode: "12 36 Countertops M", sku: "SQ-3" }),
  phKitchen({ rowId: "p4", itemName: "Kohler Purist Kitchen Faucet", costCode: "11 45 Plumbing Fixtures M", sku: "K-7505", qty: 2 }),
  phKitchen({ rowId: "p5", itemName: "Brizo Litze Kitchen Faucet", costCode: "11 45 Plumbing Fixtures M", sku: "B-63", status: "alternative" }),
  phKitchen({ rowId: "p6", itemName: "Top Knobs Bar Pull", costCode: "09 00 Finishes M", sku: "TK-1" }),
  phKitchen({ rowId: "p7", itemName: "Tech Lighting Mini Pendant", costCode: "26 51 Interior Lighting E", sku: "TL-1" }),
  phKitchen({ rowId: "p8", itemName: "White Oak Plank Flooring", costCode: "09 60 Flooring M", sku: "WO-8" }),
  phKitchen({ rowId: "p9", itemName: "Sub-Zero 36 Refrigerator", costCode: "11 30 Appliances", sku: "SZ-36" }),
  phKitchen({ rowId: "p10", itemName: "Wolf 48 Dual Fuel Range", costCode: "11 30 Appliances", sku: "W-48" }),
  phKitchen({ rowId: "p11", itemName: "Zephyr Range Hood Insert", costCode: "11 30 Appliances", sku: "Z-1" }),
  phKitchen({ rowId: "p12", itemName: "Miele Dishwasher", costCode: "11 30 Appliances", sku: "M-1" }),
  phKitchen({ rowId: "p13", itemName: "Light Gray Grout", costCode: "09 30 Tile M", sku: "G-1" }),
  phBath({ rowId: "b1", itemName: "Kohler Purist Widespread Basin Faucet", costCode: "11 45 Plumbing Fixtures M", sku: "K-14406" }),
  phBath({ rowId: "b2", itemName: "Kohler Rainhead Showerhead", costCode: "11 45 Plumbing Fixtures M", sku: "K-RH" }),
  phBath({ rowId: "b3", itemName: "Kohler Thermostatic Valve Trim", costCode: "11 45 Plumbing Fixtures M", sku: "K-VT" }),
  phBath({ rowId: "b4", itemName: "Floating Vanity Walnut", costCode: "12 30 Casework M", sku: "V-1" }),
  phBath({ rowId: "b5", itemName: "Modern Forms Cinch Sconce", costCode: "26 51 Interior Lighting E", sku: "MF-1" }),
  phBath({ rowId: "b6", itemName: "Porcelain Wall Tile WT1", costCode: "09 30 Tile M", sku: "WT1" }),
  phBath({ rowId: "b7", itemName: "Marble Floor Tile FT1", costCode: "09 30 Tile M", sku: "FT1" }),
  phBath({ rowId: "b8", itemName: "Hex Mosaic Accent AT1", costCode: "09 30 Tile M", sku: "AT1" }),
  phBath({ rowId: "b9", itemName: "Toilet Paper Holder", costCode: "10 28 Accessories", sku: "TP-1" }),
  phLiving({ rowId: "l1", itemName: "Visual Comfort Arn Chandelier", sku: "VC-1" }),
  phLiving({ rowId: "l2", itemName: "Sofa", sku: "S-1" }),
  sxKitchen({ rowId: "s1", itemName: "-Good- option - Sonneman Stiletto Pendant", costCode: "26 51 Interior Lighting E", sku: "SN-G" }),
  sxKitchen({ rowId: "s2", itemName: "Visual Comfort Pendant - BETTER", costCode: "26 51 Interior Lighting E", sku: "VC-B" }),
  sxKitchen({ rowId: "s3", itemName: "Apparatus Cloud Pendant - BEST", costCode: "26 51 Interior Lighting E", sku: "AP-X" }),
  sxKitchen({ rowId: "s4", itemName: "WAC Recessed Downlight", costCode: "26 51 Interior Lighting E", sku: "WAC-1" }),
  sxKitchen({ rowId: "s5", itemName: "Shaker Cabinet Door Sample", costCode: "12 30 Casework M", sku: "SH-1" }),
  sxPrimary({ rowId: "s6", itemName: "Waterworks Lavatory Faucet", costCode: "11 45 Plumbing Fixtures M", sku: "WW-1" }),
  sxPrimary({ rowId: "s7", itemName: "Oak Vanity", costCode: "12 30 Casework M", sku: "OV-1" }),
  sxPowder({ rowId: "s8", itemName: "Allied Maker Sconce", costCode: "26 51 Interior Lighting E", sku: "AM-1" }),
];

// Every row has a photo except the flooring.
const images = (rowId) => (rowId === "p8" ? [] : [`/fake/${rowId}.png`]);
const build = (rows, extra = {}) => buildBoards(rows, { resolveImages: images, gaps: emptyGaps(), ...extra });
const ids = (boards) => boards.map((board) => board.id);
const slotsOf = (board) => (board.items ?? board.slots).map((entry) => `${entry.slotId}=${entry.rowId ?? entry.sku}`);
const edits = (patch = {}) => ({ ...emptyRowEdits(), ...patch });

function buildDigest({ boards, gaps }) {
  return {
    boards: boards.map((board) => `${board.id} | ${board.title} | ${slotsOf(board).join(" ")}`),
    gaps: Object.fromEntries(
      Object.entries(gaps)
        .filter(([, list]) => Array.isArray(list) && list.length)
        .map(([key, list]) => [
          key,
          list.map((entry) =>
            [entry.unitType, entry.roomLabel, entry.collageType ?? "", entry.slotId ?? "", entry.rowId ?? "", entry.reason ?? ""].join("/"),
          ),
        ]),
    ),
  };
}

function previewDigest(preview) {
  return {
    boards: preview.boards.map(
      (board) => `${board.id} | ${board.title} | ${slotsOf(board).join(" ")} | open: ${board.unfilledSlots.map((slot) => slot.slotId).join(" ")}`,
    ),
    rooms: preview.rooms.map((scope) => `${scope.unitType}/${scope.roomLabel}`),
    substitutes: preview.substitutes.map((entry) => `${entry.collageType}/${entry.slotId}=${entry.rowId}`),
    conflicts: preview.conflicts.map(
      (entry) => `${entry.collageType}/${entry.slotId}=${entry.picked.rowId} over ${entry.alternates.map((alt) => alt.rowId).join(" ")}`,
    ),
    unmapped: preview.unmapped.map((entry) => entry.rowId),
    skippedRooms: preview.skippedRooms.map((entry) => `${entry.unitType}/${entry.roomLabel}=${entry.itemCount}`),
  };
}

const UNFILLED = "no library item matched this slot";

// What HEAD (867fb9a, before declared boards existed) produced for FIXTURE.
const HEAD_BUILD = {
  boards: [
    "penthouse-all-rooms-lighting | Penthouse Lighting Collage | light_l1=l1 light_p7=p7 light_b5=b5",
    "penthouse-bath-2-fixture | Penthouse Bath 2 Fixture Collage | vanity_faucet=b1 shower_head=b2 valve_trim=b3 light_fixture=b5 vanity_wood=b4 main_tile=b6 countertop=b7",
    "penthouse-bath-2-tile | Penthouse Bath 2 Tile Collage | wall_tile=b6 floor_tile=b7 accent_tile=b8 vanity_wood=b4",
    "penthouse-kitchen-appliance | Penthouse Kitchen Appliance Collage | refrigerator=p9 cooktop=p10 range_hood=p11 dishwasher=p12",
    "penthouse-kitchen-material | Penthouse Kitchen Material Palette | wood=p1 countertop=p2 faucet=p4 hardware=p6 light_fixture=p7",
    "simplex-all-rooms-best-lighting | Simplex Lighting Collage — Best | light_s3=s3 light_s4=s4 light_s8=s8",
    "simplex-all-rooms-better-lighting | Simplex Lighting Collage — Better | light_s2=s2 light_s4=s4 light_s8=s8",
    "simplex-all-rooms-good-lighting | Simplex Lighting Collage — Good | light_s1=s1 light_s4=s4 light_s8=s8",
    "simplex-kitchen-material | Simplex Kitchen Material Palette | wood=s5 light_fixture=s1",
    "simplex-primary-bath-fixture | Simplex Primary Bath Fixture Collage | vanity_faucet=s6 vanity_wood=s7",
  ],
  gaps: {
    substituteCandidates: ["Penthouse/Kitchen/kitchen_material_palette/faucet/p5/"],
    unmappedItems: ["Penthouse/Kitchen///p3/", "Penthouse/Kitchen///p13/", "Penthouse/Bath 2///b9/"],
    imagelessItems: ["Penthouse/Kitchen/kitchen_material_palette/flooring/p8/"],
    skippedRooms: ["Penthouse/Living Room////no board type maps to this room"],
    slotConflicts: [
      "Penthouse/Kitchen/kitchen_material_palette/countertop//",
      "Penthouse/Kitchen/kitchen_material_palette/light_fixture//",
      "Penthouse/Bath 2/bathroom_fixture_collage/main_tile//",
      "Simplex/Kitchen/kitchen_material_palette/light_fixture//",
    ],
    unfilledSlots: [
      "Penthouse/Kitchen/kitchen_material_palette/flooring",
      "Penthouse/Kitchen/appliance_collage/oven",
      "Penthouse/Bath 2/bathroom_fixture_collage/cabinet_hardware",
      "Penthouse/Bath 2/bathroom_fixture_collage/accent_tile",
      "Penthouse/Bath 2/bathroom_tile_collage/countertop",
      "Penthouse/Bath 2/bathroom_tile_collage/metal_finish",
      "Simplex/Kitchen/kitchen_material_palette/countertop",
      "Simplex/Kitchen/kitchen_material_palette/faucet",
      "Simplex/Kitchen/kitchen_material_palette/hardware",
      "Simplex/Kitchen/kitchen_material_palette/flooring",
      "Simplex/Kitchen/appliance_collage/refrigerator",
      "Simplex/Kitchen/appliance_collage/cooktop",
      "Simplex/Kitchen/appliance_collage/range_hood",
      "Simplex/Kitchen/appliance_collage/oven",
      "Simplex/Kitchen/appliance_collage/dishwasher",
      "Simplex/Primary Bath/bathroom_fixture_collage/shower_head",
      "Simplex/Primary Bath/bathroom_fixture_collage/valve_trim",
      "Simplex/Primary Bath/bathroom_fixture_collage/cabinet_hardware",
      "Simplex/Primary Bath/bathroom_fixture_collage/light_fixture",
      "Simplex/Primary Bath/bathroom_fixture_collage/main_tile",
      "Simplex/Primary Bath/bathroom_fixture_collage/accent_tile",
      "Simplex/Primary Bath/bathroom_fixture_collage/countertop",
      "Simplex/Powder Room/bathroom_fixture_collage/vanity_faucet",
      "Simplex/Powder Room/bathroom_fixture_collage/shower_head",
      "Simplex/Powder Room/bathroom_fixture_collage/valve_trim",
      "Simplex/Powder Room/bathroom_fixture_collage/cabinet_hardware",
      "Simplex/Powder Room/bathroom_fixture_collage/vanity_wood",
      "Simplex/Powder Room/bathroom_fixture_collage/main_tile",
      "Simplex/Powder Room/bathroom_fixture_collage/accent_tile",
      "Simplex/Powder Room/bathroom_fixture_collage/countertop",
    ].map((slot) => `${slot}//${UNFILLED}`),
    skippedBoards: [
      "Simplex/Primary Bath/bathroom_tile_collage///tile board needs all of [wall_tile, floor_tile, accent_tile]; found 0",
      "Simplex/Powder Room/bathroom_fixture_collage///only 1 slot(s) filled; minimum is 2",
    ],
  },
};

const HEAD_PREVIEW = {
  boards: [
    "penthouse-all-rooms-lighting | Penthouse Lighting Collage | light_l1=l1 light_p7=p7 light_b5=b5 | open: ",
    "penthouse-bath-2-fixture | Penthouse Bath 2 Fixture Collage | vanity_faucet=b1 shower_head=b2 valve_trim=b3 light_fixture=b5 vanity_wood=b4 main_tile=b6 countertop=b7 | open: cabinet_hardware accent_tile",
    "penthouse-bath-2-tile | Penthouse Bath 2 Tile Collage | wall_tile=b6 floor_tile=b7 accent_tile=b8 vanity_wood=b4 | open: countertop metal_finish",
    "penthouse-kitchen-appliance | Penthouse Kitchen Appliance Collage | refrigerator=p9 cooktop=p10 range_hood=p11 dishwasher=p12 | open: oven",
    "penthouse-kitchen-material | Penthouse Kitchen Material Palette | wood=p1 countertop=p2 faucet=p4 hardware=p6 light_fixture=p7 flooring=p8 | open: ",
    "simplex-all-rooms-best-lighting | Simplex Lighting Collage — Best | light_s3=s3 light_s4=s4 light_s8=s8 | open: ",
    "simplex-all-rooms-better-lighting | Simplex Lighting Collage — Better | light_s2=s2 light_s4=s4 light_s8=s8 | open: ",
    "simplex-all-rooms-good-lighting | Simplex Lighting Collage — Good | light_s1=s1 light_s4=s4 light_s8=s8 | open: ",
    "simplex-kitchen-appliance | Simplex Kitchen Appliance Collage |  | open: refrigerator cooktop range_hood oven dishwasher",
    "simplex-kitchen-material | Simplex Kitchen Material Palette | wood=s5 light_fixture=s1 | open: countertop faucet hardware flooring",
    "simplex-powder-room-fixture | Simplex Powder Room Fixture Collage | light_fixture=s8 | open: vanity_faucet shower_head valve_trim cabinet_hardware vanity_wood main_tile accent_tile countertop",
    "simplex-powder-room-tile | Simplex Powder Room Tile Collage |  | open: wall_tile floor_tile accent_tile vanity_wood countertop metal_finish",
    "simplex-primary-bath-fixture | Simplex Primary Bath Fixture Collage | vanity_faucet=s6 vanity_wood=s7 | open: shower_head valve_trim cabinet_hardware light_fixture main_tile accent_tile countertop",
    "simplex-primary-bath-tile | Simplex Primary Bath Tile Collage | vanity_wood=s7 | open: wall_tile floor_tile accent_tile countertop metal_finish",
  ],
  rooms: [
    "Penthouse/All Rooms",
    "Simplex/All Rooms — Good",
    "Simplex/All Rooms — Better",
    "Simplex/All Rooms — Best",
    "Penthouse/Kitchen",
    "Penthouse/Bath 2",
    "Simplex/Kitchen",
    "Simplex/Primary Bath",
    "Simplex/Powder Room",
  ],
  substitutes: ["kitchen_material_palette/faucet=p5"],
  conflicts: [
    "kitchen_material_palette/countertop=p2 over p3",
    "kitchen_material_palette/light_fixture=p7 over p13",
    "bathroom_fixture_collage/main_tile=b6 over b7",
    "kitchen_material_palette/light_fixture=s1 over s2 s3 s4",
  ],
  unmapped: ["p3", "p13", "b9"],
  skippedRooms: ["Penthouse/Living Room=1"],
};

// ---------------------------------------------------------------------------
// No declared boards: nothing changes
// ---------------------------------------------------------------------------

test("with no declared boards, build and preview are exactly what HEAD produced", () => {
  assert.deepEqual(buildDigest(build(FIXTURE)), HEAD_BUILD);
  assert.deepEqual(buildDigest(build(FIXTURE, { customBoards: [] })), HEAD_BUILD);
  assert.deepEqual(buildDigest(build(FIXTURE, { customBoards: new Map().values() })), HEAD_BUILD);
  assert.deepEqual(previewDigest(previewBoards(FIXTURE)), HEAD_PREVIEW);
  assert.deepEqual(previewDigest(previewBoards(FIXTURE, { customBoards: [] })), HEAD_PREVIEW);
  // Not one board is marked as declared.
  assert.ok(previewBoards(FIXTURE).boards.every((board) => board.custom === undefined));
});

test("a preview slot lists the rows it beat and the substitutes held back from it, without changing the winner", () => {
  const preview = previewBoards(FIXTURE);
  const material = preview.boards.find((board) => board.id === "penthouse-kitchen-material");
  const countertop = material.slots.find((slot) => slot.slotId === "countertop");
  assert.equal(countertop.rowId, "p2");
  assert.deepEqual(countertop.candidates, [{ rowId: "p3", itemName: "Silestone Quartz Countertop", sku: "SQ-3", kind: "alternate" }]);
  const faucet = material.slots.find((slot) => slot.slotId === "faucet");
  assert.equal(faucet.rowId, "p4");
  assert.deepEqual(faucet.candidates, [{ rowId: "p5", itemName: "Brizo Litze Kitchen Faucet", sku: "B-63", kind: "substitute" }]);
  // An uncontested slot carries no candidates key at all.
  assert.equal("candidates" in material.slots.find((slot) => slot.slotId === "wood"), false);
});

// ---------------------------------------------------------------------------
// Declared unit-wide lighting boards (rules 5 and 6)
// ---------------------------------------------------------------------------

const ONE_FIXTURE_EACH = [
  phKitchen({ rowId: "x1", itemName: "Tech Lighting Mini Pendant", costCode: "26 51 Interior Lighting E" }),
  sxKitchen({ rowId: "x2", itemName: "Sonneman Stiletto Pendant", costCode: "26 51 Interior Lighting E" }),
];

test("declaring a unit's lighting board lowers the minimum for that unit alone", () => {
  const declared = validateCustomBoard({ unitType: "Penthouse", collageType: "lighting_collage", title: "Penthouse Lights" });
  assert.deepEqual(declared, {
    id: "penthouse-all-rooms-lighting",
    unitType: "Penthouse",
    roomLabel: LIGHTING_SCOPE_LABEL,
    collageType: "lighting_collage",
    title: "Penthouse Lights",
  });

  // Undeclared, neither unit's single fixture makes a board.
  const plain = build(ONE_FIXTURE_EACH);
  assert.deepEqual(ids(plain.boards).filter((id) => id.includes("lighting")), []);

  const { boards, gaps } = build(ONE_FIXTURE_EACH, { customBoards: [declared] });
  const lighting = boards.filter((board) => board.collageType === "lighting_collage");
  assert.deepEqual(ids(lighting), ["penthouse-all-rooms-lighting"]);
  assert.equal(lighting[0].title, "Penthouse Lights");
  assert.deepEqual(slotsOf(lighting[0]), ["light_x1=x1"]);
  // Simplex, not declared, still needs two.
  assert.ok(
    gaps.skippedBoards.some(
      (entry) => entry.unitType === "Simplex" && entry.collageType === "lighting_collage" && /minimum is 2/.test(entry.reason),
    ),
  );
  assert.ok(!gaps.skippedBoards.some((entry) => entry.unitType === "Penthouse" && entry.collageType === "lighting_collage"));

  // The preview marks the declared board and titles it; Simplex's is ordinary.
  const preview = previewBoards(ONE_FIXTURE_EACH, { customBoards: [declared] });
  const previewLighting = preview.boards.filter((board) => board.collageType === "lighting_collage");
  assert.deepEqual(
    previewLighting.map((board) => [board.id, board.title, board.custom ?? false]),
    [
      ["penthouse-all-rooms-lighting", "Penthouse Lights", true],
      ["simplex-all-rooms-lighting", "Simplex Lighting Collage", false],
    ],
  );
});

test("a declared lighting board with no fixture yet is previewed empty and not built", () => {
  const declared = validateCustomBoard({ unitType: "Townhouse", collageType: "lighting_collage" });
  const preview = previewBoards(ONE_FIXTURE_EACH, { customBoards: [declared] });
  const board = preview.boards.find((entry) => entry.id === "townhouse-all-rooms-lighting");
  assert.ok(board, "previewed");
  assert.equal(board.custom, true);
  assert.deepEqual(board.slots, []);
  assert.equal(board.title, "Townhouse Lighting Collage");
  assert.equal(preview.rooms.filter((scope) => scope.unitType === "Townhouse").length, 1);
  assert.ok(!ids(build(ONE_FIXTURE_EACH, { customBoards: [declared] }).boards).includes("townhouse-all-rooms-lighting"));
});

test("on a unit with Good/Better/Best lighting, a declared All Rooms board adds no fourth board and changes no tier board", () => {
  assert.deepEqual(lightingTiersFor(FIXTURE.filter((entry) => entry.unitType === "Simplex")), ["good", "better", "best"]);
  const declared = validateCustomBoard({ unitType: "Simplex", collageType: "lighting_collage", title: "Should not appear" });
  assert.equal(declared.id, "simplex-all-rooms-lighting");
  assert.equal(declared.isolateScope, undefined);

  const before = build(FIXTURE);
  const after = build(FIXTURE, { customBoards: [declared] });
  assert.deepEqual(after.boards, before.boards);
  assert.deepEqual(after.gaps, before.gaps);
  assert.ok(!ids(after.boards).includes("simplex-all-rooms-lighting"));

  const previewBefore = previewBoards(FIXTURE);
  const previewAfter = previewBoards(FIXTURE, { customBoards: [declared] });
  assert.deepEqual(previewAfter, previewBefore);
});

test("the lowered minimum never reaches a tier board", () => {
  // One tagged fixture per tier and nothing untiered: each tier board has one
  // fixture, below the minimum of two.
  const rows = [
    sxKitchen({ rowId: "t1", itemName: "-Good- option - Pendant A", costCode: "26 51 Interior Lighting E" }),
    sxKitchen({ rowId: "t2", itemName: "Pendant B - BETTER", costCode: "26 51 Interior Lighting E" }),
    sxKitchen({ rowId: "t3", itemName: "Pendant C - BEST", costCode: "26 51 Interior Lighting E" }),
  ];
  const declared = validateCustomBoard({ unitType: "Simplex", collageType: "lighting_collage" });
  const before = build(rows);
  const after = build(rows, { customBoards: [declared] });
  assert.deepEqual(ids(after.boards).filter((id) => id.includes("lighting")), []);
  assert.deepEqual(after.gaps.skippedBoards, before.gaps.skippedBoards);
  assert.equal(after.gaps.skippedBoards.filter((entry) => entry.collageType === "lighting_collage").length, 3);
});

test("a duplicated lighting board on a tiered unit holds only the fixtures moved to it, untiered", () => {
  const alt = validateCustomBoard({ unitType: "Simplex", roomLabel: "All Rooms — Alt 1", collageType: "lighting_collage" });
  assert.equal(alt.id, "simplex-all-rooms-alt-1-lighting");
  assert.equal(alt.isolateScope, true);

  // Declared but empty: the tier boards are untouched, and the build has
  // nothing to make for it; the preview shows it empty.
  const empty = build(FIXTURE, { customBoards: [alt] });
  assert.deepEqual(empty.boards, build(FIXTURE).boards);
  const emptyPreview = previewBoards(FIXTURE, { customBoards: [alt] }).boards.find((board) => board.id === alt.id);
  assert.deepEqual([emptyPreview.custom, emptyPreview.slots.length], [true, 0]);

  // Move the untiered downlight onto it: it leaves every tier board.
  const moved = applyRowEdits(FIXTURE, edits({ overrides: new Map([["s4", { roomType: "All Rooms — Alt 1" }]]) }));
  const { boards } = build(moved, { customBoards: [alt] });
  const byId = new Map(boards.map((board) => [board.id, board]));
  assert.deepEqual(slotsOf(byId.get(alt.id)), ["light_s4=s4"]);
  assert.equal(byId.get(alt.id).title, "Simplex All Rooms — Alt 1 Lighting Collage");
  assert.deepEqual(slotsOf(byId.get("simplex-all-rooms-good-lighting")), ["light_s1=s1", "light_s8=s8"]);
  assert.deepEqual(slotsOf(byId.get("simplex-all-rooms-best-lighting")), ["light_s3=s3", "light_s8=s8"]);

  // Move every tagged fixture there instead: what is left of the unit has no
  // tier tag, so it becomes one untiered board, and the duplicate holds the
  // three tagged fixtures together.
  const tagged = applyRowEdits(
    FIXTURE,
    edits({
      overrides: new Map(["s1", "s2", "s3"].map((rowId) => [rowId, { roomType: "All Rooms — Alt 1" }])),
    }),
  );
  const flipped = build(tagged, { customBoards: [alt] });
  const lightingIds = ids(flipped.boards).filter((id) => id.startsWith("simplex") && id.endsWith("lighting"));
  assert.deepEqual(lightingIds, ["simplex-all-rooms-alt-1-lighting", "simplex-all-rooms-lighting"]);
  const flippedById = new Map(flipped.boards.map((board) => [board.id, board]));
  assert.deepEqual(slotsOf(flippedById.get(alt.id)), ["light_s1=s1", "light_s2=s2", "light_s3=s3"]);
  assert.deepEqual(slotsOf(flippedById.get("simplex-all-rooms-lighting")), ["light_s4=s4", "light_s8=s8"]);
});

// ---------------------------------------------------------------------------
// Declared room boards
// ---------------------------------------------------------------------------

test("an isolated Kitchen alternate builds from one slot and keeps its rows off the automatic boards", () => {
  const alt = validateCustomBoard({
    unitType: "Penthouse",
    roomLabel: "Kitchen — Alt 1",
    collageType: "kitchen_material_palette",
    title: "Kitchen option B",
  });
  assert.deepEqual(alt, {
    id: "penthouse-kitchen-alt-1-material",
    unitType: "Penthouse",
    roomLabel: "Kitchen — Alt 1",
    collageType: "kitchen_material_palette",
    title: "Kitchen option B",
    isolateScope: true,
  });
  const moved = applyRowEdits(
    FIXTURE,
    edits({
      overrides: new Map([
        ["p3", { roomType: "Kitchen — Alt 1" }],
        ["p12", { roomType: "Kitchen — Alt 1" }],
      ]),
    }),
  );
  const { boards, gaps } = build(moved, { customBoards: [alt] });
  const byId = new Map(boards.map((board) => [board.id, board]));
  assert.deepEqual(slotsOf(byId.get(alt.id)), ["countertop=p3"]);
  assert.equal(byId.get(alt.id).title, "Kitchen option B");
  // No undeclared companion board for the alternate scope.
  assert.ok(!ids(boards).includes("penthouse-kitchen-alt-1-appliance"));
  // The original kitchen lost the moved rows and nothing else.
  assert.deepEqual(
    slotsOf(byId.get("penthouse-kitchen-appliance")),
    ["refrigerator=p9", "cooktop=p10", "range_hood=p11"],
  );
  assert.deepEqual(slotsOf(byId.get("penthouse-kitchen-material")), slotsOf(build(FIXTURE).boards.find((b) => b.id === "penthouse-kitchen-material")));
  // The dishwasher reaches no board in the isolated scope, so it is reported
  // there, once.
  const unmapped = gaps.unmappedItems.filter((entry) => entry.rowId === "p12");
  assert.deepEqual(unmapped.map((entry) => entry.roomLabel), ["Kitchen — Alt 1"]);
  assert.ok(!gaps.unmappedItems.some((entry) => entry.rowId === "p3"));

  const preview = previewBoards(moved, { customBoards: [alt] });
  const previewAlt = preview.boards.find((board) => board.id === alt.id);
  assert.equal(previewAlt.custom, true);
  assert.equal(previewAlt.title, "Kitchen option B");
  assert.deepEqual(slotsOf(previewAlt), ["countertop=p3"]);
  assert.deepEqual(preview.unmapped.filter((entry) => entry.rowId === "p12").map((entry) => entry.roomLabel), ["Kitchen — Alt 1"]);
  assert.equal(preview.rooms.filter((scope) => scope.roomLabel === "Kitchen — Alt 1").length, 1);
});

test("a Bath alternate is isolated only when declared so, unlike a Kitchen alternate", () => {
  // The bath rules match a room by prefix, so "Bath 2 — Alt 1" is a room they
  // already map: undeclared isolation leaves its rows on the automatic boards
  // (an undeclared tile sibling, the unit-wide lighting board).
  const room = "Bath 2 — Alt 1";
  const plain = validateCustomBoard({ unitType: "Penthouse", roomLabel: room, collageType: "bathroom_fixture_collage" });
  const isolated = validateCustomBoard({ unitType: "Penthouse", roomLabel: room, collageType: "bathroom_fixture_collage", isolateScope: true });
  assert.equal(plain.isolateScope, undefined);
  assert.equal(isolated.isolateScope, true);
  assert.equal(plain.id, "penthouse-bath-2-alt-1-fixture");

  const moved = applyRowEdits(
    FIXTURE,
    edits({ overrides: new Map(["b1", "b4", "b5", "b6", "b7", "b8"].map((rowId) => [rowId, { roomType: room }])) }),
  );

  const open = build(moved, { customBoards: [plain] });
  assert.deepEqual(
    ids(open.boards).filter((id) => id.startsWith("penthouse-bath-2-alt-1")),
    ["penthouse-bath-2-alt-1-fixture", "penthouse-bath-2-alt-1-tile"],
  );
  assert.ok(slotsOf(open.boards.find((board) => board.id === "penthouse-all-rooms-lighting")).includes("light_b5=b5"));

  const closed = build(moved, { customBoards: [isolated] });
  const byId = new Map(closed.boards.map((board) => [board.id, board]));
  assert.deepEqual(ids(closed.boards).filter((id) => id.startsWith("penthouse-bath-2-alt-1")), ["penthouse-bath-2-alt-1-fixture"]);
  assert.deepEqual(slotsOf(byId.get(isolated.id)), [
    "vanity_faucet=b1",
    "light_fixture=b5",
    "vanity_wood=b4",
    "main_tile=b6",
    "countertop=b7",
  ]);
  assert.deepEqual(slotsOf(byId.get("penthouse-all-rooms-lighting")), ["light_l1=l1", "light_p7=p7"]);
  // The accent mosaic has no declared tile board to go to, so it is reported
  // under the alternate scope.
  assert.deepEqual(
    closed.gaps.unmappedItems.filter((entry) => entry.roomLabel === room).map((entry) => entry.rowId),
    ["b8"],
  );
});

test("a declared tile board is built without the tile gate, from one slot", () => {
  const declared = validateCustomBoard({ unitType: "Simplex", roomLabel: "Primary Bath", collageType: "bathroom_tile_collage" });
  assert.equal(declared.id, "simplex-primary-bath-tile");
  assert.equal(declared.isolateScope, undefined, "a room the rules already map is not isolated");
  assert.ok(!ids(build(FIXTURE).boards).includes(declared.id));

  const { boards, gaps } = build(FIXTURE, { customBoards: [declared] });
  const tile = boards.find((board) => board.id === declared.id);
  assert.deepEqual(slotsOf(tile), ["vanity_wood=s7"]);
  assert.ok(!gaps.skippedBoards.some((entry) => entry.collageType === "bathroom_tile_collage" && entry.roomLabel === "Primary Bath"));
  // Its sibling fixture board is exactly as before.
  assert.deepEqual(
    boards.find((board) => board.id === "simplex-primary-bath-fixture"),
    build(FIXTURE).boards.find((board) => board.id === "simplex-primary-bath-fixture"),
  );
  // Declaring the same id twice builds it once.
  assert.equal(build(FIXTURE, { customBoards: [declared, declared] }).boards.filter((board) => board.id === declared.id).length, 1);
});

test("pins, removed rows and removed boards work on declared boards as on any other", () => {
  const alt = validateCustomBoard({ unitType: "Penthouse", roomLabel: "Kitchen — Alt 1", collageType: "kitchen_material_palette" });
  const overrides = new Map(["p3", "p4", "p5"].map((rowId) => [rowId, { roomType: "Kitchen — Alt 1" }]));

  // The substitute faucet is held back until a person pins it.
  const unpinned = build(applyRowEdits(FIXTURE, edits({ overrides })), { customBoards: [alt] });
  assert.deepEqual(slotsOf(unpinned.boards.find((board) => board.id === alt.id)), ["countertop=p3", "faucet=p4"]);

  const pins = new Map([["p5", { collageType: "kitchen_material_palette", slotId: "faucet" }]]);
  const rows = applyRowEdits(FIXTURE, edits({ overrides, pins }));
  const pinned = build(rows, { customBoards: [alt], pins });
  assert.deepEqual(slotsOf(pinned.boards.find((board) => board.id === alt.id)), ["countertop=p3", "faucet=p5"]);
  const previewSlot = previewBoards(rows, { customBoards: [alt], pins })
    .boards.find((board) => board.id === alt.id)
    .slots.find((slot) => slot.slotId === "faucet");
  assert.deepEqual([previewSlot.rowId, previewSlot.pinned], ["p5", true]);

  // A removed row leaves the declared board too.
  const excluded = applyRowEdits(FIXTURE, edits({ overrides, excluded: new Map([["p3", FIXTURE[2]]]) }));
  assert.deepEqual(slotsOf(build(excluded, { customBoards: [alt] }).boards.find((board) => board.id === alt.id)), ["faucet=p4"]);

  // Removing the declared board removes it from build and preview alike, and
  // nothing else.
  const built = build(applyRowEdits(FIXTURE, edits({ overrides })), { customBoards: [alt] }).boards;
  const previewed = previewBoards(applyRowEdits(FIXTURE, edits({ overrides })), { customBoards: [alt] }).boards;
  const keptBuilt = excludeBoards(built, [alt.id]);
  const keptPreview = excludeBoards(previewed, new Set([alt.id]));
  assert.deepEqual(ids(keptBuilt), ids(built).filter((id) => id !== alt.id));
  assert.deepEqual(ids(keptPreview), ids(previewed).filter((id) => id !== alt.id));
});

test("build and preview agree on which declared boards exist", () => {
  const customs = [
    validateCustomBoard({ unitType: "Penthouse", collageType: "lighting_collage", title: "PH lights" }),
    validateCustomBoard({ unitType: "Simplex", collageType: "lighting_collage" }),
    validateCustomBoard({ unitType: "Simplex", roomLabel: "All Rooms — Alt 1", collageType: "lighting_collage" }),
    validateCustomBoard({ unitType: "Penthouse", roomLabel: "Kitchen — Alt 1", collageType: "kitchen_material_palette" }),
    validateCustomBoard({ unitType: "Penthouse", roomLabel: "Kitchen — Alt 1", collageType: "appliance_collage" }),
    validateCustomBoard({ unitType: "Simplex", roomLabel: "Primary Bath", collageType: "bathroom_tile_collage" }),
  ];
  const rows = applyRowEdits(
    FIXTURE,
    edits({
      overrides: new Map([
        ["p3", { roomType: "Kitchen — Alt 1" }],
        ["p12", { roomType: "Kitchen — Alt 1" }],
        ["s4", { roomType: "All Rooms — Alt 1" }],
      ]),
    }),
  );
  const built = build(rows, { customBoards: customs }).boards;
  const preview = previewBoards(rows, { customBoards: customs }).boards;
  // Every built board is previewed under the same id.
  for (const id of ids(built)) assert.ok(ids(preview).includes(id), `${id} previewed`);
  // Every declared board the preview shows with something on it is built.
  for (const board of preview.filter((entry) => entry.custom && entry.slots.length)) {
    assert.ok(ids(built).includes(board.id), `${board.id} built`);
  }
  assert.deepEqual(
    preview.filter((board) => board.custom).map((board) => board.id).sort(),
    [
      "penthouse-all-rooms-lighting",
      "penthouse-kitchen-alt-1-appliance",
      "penthouse-kitchen-alt-1-material",
      "simplex-all-rooms-alt-1-lighting",
      "simplex-primary-bath-tile",
    ],
  );
  // Each declared board is previewed once.
  assert.equal(new Set(ids(preview)).size, preview.length);
  assert.equal(new Set(ids(built)).size, built.length);
});

// ---------------------------------------------------------------------------
// Row overrides and board titles
// ---------------------------------------------------------------------------

test("validateRowOverride keeps only known fields, cleaned, and refuses what would break a row", () => {
  assert.deepEqual(
    validateRowOverride({
      itemName: "  Kohler   Purist Faucet ",
      roomType: " Bathroom #2 ",
      status: " Alternative ",
      sku: " K-1 ",
      qty: "3",
      unknownField: "dropped",
    }),
    { itemName: "Kohler Purist Faucet", roomType: "Bathroom #2", status: "alternative", sku: "K-1", qty: 3 },
  );
  assert.throws(() => validateRowOverride(null), /must be an object/);
  assert.throws(() => validateRowOverride([]), /must be an object/);
  assert.throws(() => validateRowOverride({ itemName: "   " }), /name/);
  assert.throws(() => validateRowOverride({ unitType: "" }), /unit type/);
  assert.throws(() => validateRowOverride({ roomType: "" }), /room/);
  assert.throws(() => validateRowOverride({ qty: "0" }), /positive/);
  assert.throws(() => validateRowOverride({ qty: "many" }), /positive/);
  // A field may be cleared where a blank is meaningful.
  assert.deepEqual(validateRowOverride({ costCode: "", reference: "" }), { costCode: "", reference: "" });
});

test("applyRowEdits lays overrides over sheet and hand-added rows, normalizing the room as the reader does", () => {
  const manual = manualRow({ unitType: "Penthouse", roomType: "Kitchen", itemName: "Hand-added pendant" }, "manual-a");
  const overrides = new Map([
    ["p3", validateRowOverride({ roomType: "Bathroom #2", unitType: "Simplex" })],
    ["p6", validateRowOverride({ itemName: "Top Knobs Edgewater Pull", qty: "4", status: "Alternative" })],
    ["manual-a", validateRowOverride({ roomType: "Living Room" })],
    ["b9", validateRowOverride({ itemName: "Removed anyway" })],
  ]);
  const rows = applyRowEdits(FIXTURE, edits({ manual: [manual], overrides, excluded: new Map([["b9", FIXTURE[21]]]) }));
  const byId = new Map(rows.map((entry) => [entry.rowId, entry]));

  assert.equal(rows.length, FIXTURE.length, "one excluded, one manual added");
  assert.equal(byId.has("b9"), false);
  assert.deepEqual(
    [byId.get("p3").unitType, byId.get("p3").roomLabel, byId.get("p3").roomOriginal],
    // The label the sheet reader gave "Bathroom #2" before the wider room
    // rules, kept so its boards' ids stay put.
    ["Simplex", "Bath #2", "Bathroom #2"],
  );
  assert.deepEqual(
    [byId.get("p6").itemName, byId.get("p6").qty, byId.get("p6").status],
    ["Top Knobs Edgewater Pull", 4, "alternative"],
  );
  assert.equal(byId.get("manual-a").roomLabel, "Living Room");
  assert.equal(rows.at(-1).rowId, "manual-a", "hand-added rows still come last");
  // Untouched rows are the same objects.
  assert.equal(byId.get("p1"), FIXTURE[0]);
  // No overrides at all: the rows as before.
  assert.deepEqual(applyRowEdits(FIXTURE, { manual: [], excluded: new Map(), excludedBoards: new Map(), pins: new Map() }), FIXTURE);
});

test("board titles apply to preview and built boards alike, and a blank title keeps the derived one", () => {
  const titles = new Map([
    ["penthouse-kitchen-material", "  Option A — warm  "],
    ["penthouse-bath-2-tile", "   "],
  ]);
  const built = applyBoardTitles(build(FIXTURE).boards, titles);
  const previewed = applyBoardTitles(previewBoards(FIXTURE).boards, Object.fromEntries(titles));
  for (const boards of [built, previewed]) {
    const byId = new Map(boards.map((board) => [board.id, board]));
    assert.equal(byId.get("penthouse-kitchen-material").title, "Option A — warm");
    assert.equal(byId.get("penthouse-bath-2-tile").title, "Penthouse Bath 2 Tile Collage");
  }
  const untouched = build(FIXTURE).boards;
  assert.equal(applyBoardTitles(untouched, undefined), untouched);
});

// ---------------------------------------------------------------------------
// One-click swap
// ---------------------------------------------------------------------------

test("swapSlotWinnerPins clears competing pins on that slot in that room, and pins the winner", () => {
  const rows = [
    ...FIXTURE,
    phKitchen({ rowId: "p20", itemName: "Another Countertop", roomLabel: "kitchen" }),
    inRoom("Simplex", "Kitchen")({ rowId: "s20", itemName: "Simplex Countertop" }),
  ];
  const pins = new Map([
    ["p2", { collageType: "kitchen_material_palette", slotId: "countertop" }],
    ["p20", { collageType: "kitchen_material_palette", slotId: "countertop" }],
    ["p4", { collageType: "kitchen_material_palette", slotId: "faucet" }],
    ["s20", { collageType: "kitchen_material_palette", slotId: "countertop" }],
    ["b7", { collageType: "bathroom_fixture_collage", slotId: "countertop" }],
  ]);
  const swap = swapSlotWinnerPins({
    rows,
    pins,
    unitType: " penthouse ",
    roomLabel: "Kitchen",
    collageType: "kitchen_material_palette",
    slotId: "countertop",
    winnerRowId: "p3",
  });
  // Same unit and room (case-insensitively), same slot: cleared. Another
  // slot, another unit, another board type: left alone.
  assert.deepEqual(swap.clearRowIds, ["p2", "p20"]);
  assert.deepEqual(swap.pin, { collageType: "kitchen_material_palette", slotId: "countertop" });

  // The room is compared after normalization, as the rows' labels are.
  const bath = swapSlotWinnerPins({
    rows,
    pins,
    unitType: "Penthouse",
    roomLabel: "Bathroom 2",
    collageType: "bathroom_fixture_collage",
    slotId: "countertop",
    winnerRowId: "b6",
  });
  assert.deepEqual(bath.clearRowIds, ["b7"]);

  // Pinning the current winner again clears nothing of its own.
  assert.deepEqual(
    swapSlotWinnerPins({ rows, pins, unitType: "Penthouse", roomLabel: "Kitchen", collageType: "kitchen_material_palette", slotId: "countertop", winnerRowId: "p2" }).clearRowIds,
    ["p20"],
  );
});

test("a lighting swap only pins the winner: every fixture has its own lighting slot", () => {
  const pins = new Map([
    ["l1", { collageType: "lighting_collage", slotId: "light_fixture" }],
    ["p7", { collageType: "lighting_collage", slotId: "light_fixture" }],
  ]);
  const swap = swapSlotWinnerPins({
    rows: FIXTURE,
    pins,
    unitType: "Penthouse",
    roomLabel: LIGHTING_SCOPE_LABEL,
    collageType: "lighting_collage",
    slotId: "light_l1",
    winnerRowId: "b5",
  });
  assert.deepEqual(swap, { clearRowIds: [], pin: { collageType: "lighting_collage", slotId: "light_fixture" } });
});

test("swapSlotWinnerPins refuses a slot the board type does not have", () => {
  assert.throws(
    () =>
      swapSlotWinnerPins({
        rows: FIXTURE,
        pins: new Map(),
        unitType: "Penthouse",
        roomLabel: "Kitchen",
        collageType: "kitchen_material_palette",
        slotId: "shower_head",
        winnerRowId: "p3",
      }),
    /not a slot on the kitchen_material_palette board/,
  );
});

// ---------------------------------------------------------------------------
// validateCustomBoard: Kitchen boards stay Kitchen, Bath boards stay Bath
// ---------------------------------------------------------------------------

test("validateCustomBoard keeps each board type to its kind of room", () => {
  // Defaults per type.
  assert.equal(validateCustomBoard({ unitType: "Penthouse", collageType: "kitchen_material_palette" }).roomLabel, "Kitchen");
  assert.equal(validateCustomBoard({ unitType: "Penthouse", collageType: "appliance_collage" }).id, "penthouse-kitchen-appliance");
  assert.equal(validateCustomBoard({ unitType: "Penthouse", collageType: "bathroom_fixture_collage" }).roomLabel, "Primary Bath");
  assert.equal(validateCustomBoard({ unitType: "Penthouse", collageType: "lighting_collage" }).roomLabel, LIGHTING_SCOPE_LABEL);

  // Room labels are normalized like a sheet's.
  assert.equal(
    validateCustomBoard({ unitType: "Penthouse", roomLabel: "Bathroom 2", collageType: "bathroom_tile_collage" }).id,
    "penthouse-bath-2-tile",
  );
  assert.equal(
    validateCustomBoard({ unitType: "Penthouse", roomLabel: "  All   Rooms —  Alt 2 ", collageType: "lighting_collage" }).roomLabel,
    "All Rooms — Alt 2",
  );

  // Lighting boards are unit-wide. One on a real room would isolate that
  // room's rows and silently empty its fixture and tile boards.
  for (const roomLabel of ["Bathroom 2", "Kitchen", "Living Room", "Rooms — Alt 1"]) {
    assert.throws(
      () => validateCustomBoard({ unitType: "Penthouse", roomLabel, collageType: "lighting_collage" }),
      /boards are unit-wide: use "All Rooms"/,
      roomLabel,
    );
  }

  // Kitchen types need a kitchen; bath types need a bath.
  assert.throws(
    () => validateCustomBoard({ unitType: "Penthouse", roomLabel: "Primary Bath", collageType: "kitchen_material_palette" }),
    /requires a Kitchen room label/,
  );
  assert.throws(
    () => validateCustomBoard({ unitType: "Penthouse", roomLabel: "Living Room", collageType: "appliance_collage" }),
    /requires a Kitchen room label/,
  );
  assert.throws(
    () => validateCustomBoard({ unitType: "Penthouse", roomLabel: "Kitchen", collageType: "bathroom_fixture_collage" }),
    /requires a Bath or Powder room label/,
  );
  assert.throws(
    () => validateCustomBoard({ unitType: "Penthouse", roomLabel: "Bedroom 2", collageType: "bathroom_tile_collage" }),
    /requires a Bath or Powder room label/,
  );
  assert.doesNotThrow(() => validateCustomBoard({ unitType: "Penthouse", roomLabel: "Powder Room", collageType: "bathroom_fixture_collage" }));

  // A tier board is never declared.
  for (const roomLabel of ["All Rooms — Good", "all rooms - better", "ALL ROOMS — BEST"]) {
    assert.throws(
      () => validateCustomBoard({ unitType: "Simplex", roomLabel, collageType: "lighting_collage" }),
      /Good\/Better\/Best lighting board/,
      roomLabel,
    );
  }
  assert.doesNotThrow(() => validateCustomBoard({ unitType: "Simplex", roomLabel: "All Rooms — Good — Alt 1", collageType: "lighting_collage" }));

  // Malformed declarations.
  assert.throws(() => validateCustomBoard(null), /requires/);
  assert.throws(() => validateCustomBoard([]), /requires/);
  assert.throws(() => validateCustomBoard({ unitType: "Penthouse", collageType: "sofa_collage" }), /not a supported/);
  assert.throws(() => validateCustomBoard({ unitType: "  ", collageType: "lighting_collage" }), /unit type/);
});

test("a declaration is isolated when its room is not one the rules map, or when asked", () => {
  const isolated = (input) => validateCustomBoard(input).isolateScope === true;
  assert.equal(isolated({ unitType: "Penthouse", roomLabel: "Kitchen", collageType: "kitchen_material_palette" }), false);
  assert.equal(isolated({ unitType: "Penthouse", roomLabel: "Kitchen — Alt 1", collageType: "kitchen_material_palette" }), true);
  assert.equal(isolated({ unitType: "Penthouse", roomLabel: "Butler's Pantry Kitchen", collageType: "kitchen_material_palette" }), true);
  assert.equal(isolated({ unitType: "Penthouse", roomLabel: "Bath 2", collageType: "bathroom_fixture_collage" }), false);
  assert.equal(isolated({ unitType: "Penthouse", collageType: "lighting_collage" }), false);
  assert.equal(isolated({ unitType: "Penthouse", roomLabel: "All Rooms — Alt 1", collageType: "lighting_collage" }), true);
  assert.equal(isolated({ unitType: "Penthouse", roomLabel: "Kitchen", collageType: "kitchen_material_palette", isolateScope: true }), true);
  // The id is the one boardIdFor mints, so a declared board and an automatic
  // board for the same scope are the same board.
  const declared = validateCustomBoard({ unitType: "Penthouse", roomLabel: "Kitchen", collageType: "appliance_collage", title: "  Appliances  " });
  assert.equal(declared.id, boardIdFor("Penthouse", "Kitchen", "appliance_collage"));
  assert.equal(declared.title, "Appliances");
});
