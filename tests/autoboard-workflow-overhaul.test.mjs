// The Review Boards overview's shared-core pieces, as the incoming build tested
// them: room-label aliases, which rooms get board types, the unit/room facets,
// the overview's board filters and tallies, row overrides and board titles.
//
// Brought in from the incoming build and adapted to the port. Where the port
// decided differently, the assertion states the port's behaviour and says
// why. The full room-label tables (every label that had boards before the
// wider rules, and every one that newly gets them) live in
// autoboard-import-sources.test.mjs; the cases here are the incoming build's.
//
// Runs against app/lib/autoboard directly (the shared core).

import test from "node:test";
import assert from "node:assert/strict";

import { normalizeRoomLabel, normalizedRow } from "../app/lib/autoboard/source.ts";
import { boardTypesForRoom } from "../app/lib/autoboard/match.ts";
import {
  filterProposedBoards,
  previewBoards,
  sheetFacets,
  summarizeProposals,
} from "../app/lib/autoboard/preview.ts";
import {
  applyBoardTitles,
  applyRowEdits,
  emptyRowEdits,
  validateRowOverride,
} from "../app/lib/autoboard/row-edits.ts";

test("normalizeRoomLabel collapses common Smartsheet room variants, and leaves a label that already had boards as it was", () => {
  assert.equal(normalizeRoomLabel("Kitchen Island"), "Kitchen");
  assert.equal(normalizeRoomLabel("Main Kitchen"), "Kitchen");
  assert.equal(normalizeRoomLabel("Chef's Kitchen"), "Kitchen");
  assert.equal(normalizeRoomLabel("Master Bathroom"), "Primary Bath");
  assert.equal(normalizeRoomLabel("Half Bathroom"), "Powder Room");
  assert.equal(normalizeRoomLabel("Guest Bathroom"), "Guest Bath");
  assert.equal(normalizeRoomLabel("Laundry"), "Laundry");
  assert.equal(normalizeRoomLabel("Living Room"), "Living Room");

  // Port: each of these produced room boards before the wider room rules, so
  // it keeps the label it had then. A project's notes, titles, removed boards
  // and paid renders are keyed by those boards' ids, and the label is what the
  // title shows. The incoming build moved them to "Primary Bath", "Powder
  // Room", "Bath 2" and "Bath 3".
  assert.equal(normalizeRoomLabel("Primary Bathroom 1"), "Primary Bathroom 1");
  assert.equal(normalizeRoomLabel("Powder"), "Powder");
  assert.equal(normalizeRoomLabel("Bath #2"), "Bath #2");
  assert.equal(normalizeRoomLabel("Bathroom #3"), "Bath #3");
});

test("boardTypesForRoom maps named baths without capturing non-bath rooms", () => {
  assert.deepEqual(boardTypesForRoom("Guest Bath"), ["bathroom_fixture_collage", "bathroom_tile_collage"]);
  assert.deepEqual(boardTypesForRoom("Hall Bath"), ["bathroom_fixture_collage", "bathroom_tile_collage"]);
  assert.deepEqual(boardTypesForRoom("Ensuite"), ["bathroom_fixture_collage", "bathroom_tile_collage"]);
  assert.deepEqual(boardTypesForRoom("Laundry"), []);
  assert.deepEqual(boardTypesForRoom("Living Room"), []);
  assert.deepEqual(boardTypesForRoom("Primary Bedroom"), []);
});

test("sheetFacets deduplicates unit types and rooms case-insensitively", () => {
  const rows = [
    normalizedRow({ rowId: "1", itemName: "Calacatta Quartz Countertop", unitType: "Penthouse", roomType: "Kitchen" }),
    normalizedRow({ rowId: "2", itemName: "Sub-Zero Fridge", unitType: "PENTHOUSE", roomType: "Kitchen Island" }),
    normalizedRow({ rowId: "3", itemName: "Kohler Faucet", unitType: "penthouse", roomType: "Master Bathroom" }),
  ];

  const facets = sheetFacets(rows);
  assert.equal(facets.unitTypes.length, 1);
  assert.equal(facets.unitTypes[0].value, "Penthouse");
  assert.equal(facets.unitTypes[0].rowCount, 3);
  assert.deepEqual(
    facets.rooms.map((r) => [r.value, r.rowCount]),
    [
      ["Kitchen", 2],
      ["Primary Bath", 1],
    ],
  );
});

test("filterProposedBoards and summarizeProposals prune empty and unwanted board types", () => {
  const rows = [
    normalizedRow({ rowId: "1", itemName: "Calacatta Quartz Countertop", unitType: "Penthouse", roomType: "Kitchen" }),
    normalizedRow({ rowId: "2", itemName: "Brizo Kitchen Faucet", unitType: "Penthouse", roomType: "Kitchen", costCode: "11 45" }),
    normalizedRow({ rowId: "3", itemName: "Kohler Purist Basin Faucet", unitType: "Penthouse", roomType: "Primary Bath", costCode: "11 45" }),
  ];

  const preview = previewBoards(rows);
  const summary = summarizeProposals(preview.boards);
  assert.equal(summary.total, preview.boards.length);
  assert.ok(summary.empty > 0, "Kitchen & Primary Bath should produce some empty board types by default");
  assert.ok(summary.viable >= 1, "Kitchen material palette has 2 filled slots");

  const nonEmpty = filterProposedBoards(preview.boards, { hideEmpty: true });
  assert.ok(nonEmpty.every((b) => b.slots.length >= 1));
  assert.equal(nonEmpty.length, summary.total - summary.empty);

  const fixturesOnly = filterProposedBoards(preview.boards, {
    collageTypes: ["bathroom_fixture_collage"],
    hideEmpty: true,
  });
  assert.equal(fixturesOnly.length, 1);
  assert.equal(fixturesOnly[0].roomLabel, "Primary Bath");

  const searched = filterProposedBoards(preview.boards, { search: "calacatta" });
  assert.equal(searched.length, 1);
  assert.equal(searched[0].collageType, "kitchen_material_palette");
});

test("RowOverride validates and moves rows across rooms while surviving refresh", () => {
  const original = [
    normalizedRow({
      rowId: "r-1",
      itemName: "Unmapped Pendant",
      unitType: "Unit A",
      roomType: "Living Room",
      sku: "OLD-1",
    }),
  ];

  const override = validateRowOverride({
    itemName: "Calacatta Quartz Countertop",
    unitType: "Penthouse",
    roomType: "Main Kitchen",
    sku: "NEW-42",
    qty: "2",
  });
  assert.equal(override.qty, 2);

  const edits = emptyRowEdits();
  edits.overrides.set("r-1", override);

  const effective = applyRowEdits(original, edits);
  assert.equal(effective.length, 1);
  assert.equal(effective[0].itemName, "Calacatta Quartz Countertop");
  assert.equal(effective[0].unitType, "Penthouse");
  assert.equal(effective[0].roomLabel, "Kitchen");
  assert.equal(effective[0].sku, "NEW-42");
  assert.equal(effective[0].qty, 2);

  const preview = previewBoards(effective);
  const kitchenMat = preview.boards.find(
    (b) => b.unitType === "Penthouse" && b.roomLabel === "Kitchen" && b.collageType === "kitchen_material_palette",
  );
  assert.ok(kitchenMat);
  assert.equal(kitchenMat.slots.length, 1);
  assert.equal(kitchenMat.slots[0].rowId, "r-1");
});

test("applyBoardTitles overrides matching board titles without altering others", () => {
  const boards = [
    { id: "penthouse__kitchen__kitchen_material_palette", title: "Penthouse Kitchen Material Palette" },
    { id: "penthouse__kitchen__appliance_collage", title: "Penthouse Kitchen Appliance Collage" },
  ];

  const titled = applyBoardTitles(
    boards,
    new Map([["penthouse__kitchen__kitchen_material_palette", "PH Kitchen — Finishes Rev 2"]]),
  );

  assert.equal(titled[0].title, "PH Kitchen — Finishes Rev 2");
  assert.equal(titled[1].title, "Penthouse Kitchen Appliance Collage");
});
