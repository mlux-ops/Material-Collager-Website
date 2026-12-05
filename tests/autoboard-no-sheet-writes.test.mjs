// Only one action writes to a project's Smartsheet: adding a row
// (addProjectRow -> addSheetRow). Every other edit — overrides, moves, pins,
// row removal, declared boards, duplicates, slot swaps, titles, bulk board
// removal and restore, local-only rows — is stored beside the project and
// leaves the sheet alone. A refresh re-reads the sheet and every one of those
// edits is still on top.
//
// Smartsheet is a stubbed fetch here: every request is recorded, so "no
// write" is checked on the wire, not on which function was called.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

installWorkerEnv({
  DB: createFakeD1(),
  OUTPUTS: createFakeR2(),
  SMARTSHEET_ACCESS_TOKEN: { get: async () => "sheet-token" },
});

const SHEET_ID = "1234567890123456";
const COLUMNS = [
  { id: 11, title: "Cost Code" },
  { id: 12, title: "Unit Type" },
  { id: 13, title: "Room Type" },
  { id: 14, title: "Primary Column", primary: true },
  { id: 15, title: "SKU" },
  { id: 16, title: "Reference" },
  { id: 17, title: "Qty" },
];
const ID = Object.fromEntries(COLUMNS.map((column) => [column.title, column.id]));
function sheetRow(id, values) {
  return { id, rowNumber: id - 200, cells: Object.entries(values).map(([title, value]) => ({ columnId: ID[title], value, displayValue: String(value) })) };
}
const sheet = {
  id: Number(SHEET_ID),
  name: "Finish schedule",
  version: 1,
  columns: COLUMNS,
  rows: [
    sheetRow(201, { "Primary Column": "Odin Faucet", "Unit Type": "Penthouse", "Room Type": "Primary Bath", "Cost Code": "11 45", SKU: "BR-1" }),
    sheetRow(202, { "Primary Column": "Rain Shower Head", "Unit Type": "Penthouse", "Room Type": "Primary Bath", "Cost Code": "11 45", SKU: "BR-2" }),
    sheetRow(203, { "Primary Column": "Litze Faucet", "Unit Type": "Penthouse", "Room Type": "Primary Bath", "Cost Code": "11 45", SKU: "BR-3" }),
    sheetRow(204, { "Primary Column": "Wall Tile", "Unit Type": "Penthouse", "Room Type": "Primary Bath", "Cost Code": "09 30", SKU: "T-1" }),
    sheetRow(205, { "Primary Column": "Range Hood", "Unit Type": "Penthouse", "Room Type": "Kitchen", "Cost Code": "11 30", SKU: "K-1" }),
  ],
};

const requests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  requests.push({ method, host: url.host, path: url.pathname, authorization: headers.get("authorization") });
  if (url.host !== "api.smartsheet.com") return new Response("not here", { status: 404 });
  if (method === "GET" && url.pathname === `/2.0/sheets/${SHEET_ID}`) return Response.json(sheet);
  if (method === "POST" && url.pathname === `/2.0/sheets/${SHEET_ID}/rows`) {
    const [body] = JSON.parse(init.body);
    const added = { id: 299, rowNumber: 99, cells: body.cells.map((cell) => ({ ...cell, displayValue: String(cell.value) })) };
    sheet.rows.push(added);
    return Response.json({ result: [{ id: added.id, rowNumber: added.rowNumber }] });
  }
  return new Response("unexpected", { status: 500 });
};

const projects = await import("../app/lib/autoboard-projects.ts");

function sheetWrites(from = 0) {
  return requests.slice(from).filter((entry) => entry.host === "api.smartsheet.com" && entry.method !== "GET");
}

function rowIdOf(project, itemName) {
  const row = project.rows.find((entry) => entry.itemName === itemName);
  assert.ok(row, itemName);
  return row.rowId;
}

const created = await projects.createProject({ name: "Sheet project", sheetId: SHEET_ID });
const PROJECT = created.id;

test("every edit except adding a row leaves the sheet alone", async () => {
  const from = requests.length;
  let project = await projects.getProject(PROJECT);
  const faucet = rowIdOf(project, "Odin Faucet");
  const shower = rowIdOf(project, "Rain Shower Head");
  const litze = rowIdOf(project, "Litze Faucet");
  const hood = rowIdOf(project, "Range Hood");
  const fixtureBoard = project.preview.boards.find((board) => board.slots.some((slot) => slot.rowId === faucet));
  assert.ok(fixtureBoard);

  await projects.setProjectRowOverride(PROJECT, shower, { itemName: "Rain Shower Head, 12in" });
  await projects.moveProjectRow(PROJECT, hood, { override: { roomType: "Primary Bath" }, pin: null });
  await projects.setProjectRowPin(PROJECT, litze, { collageType: "bathroom_fixture_collage", slotId: "vanity_faucet" });
  await projects.swapProjectSlotWinner(PROJECT, {
    unitType: "Penthouse",
    roomLabel: "Primary Bath",
    collageType: "bathroom_fixture_collage",
    slotId: "vanity_faucet",
    rowId: faucet,
  });
  await projects.setProjectRowExcluded(PROJECT, rowIdOf(project, "Wall Tile"), true);
  await projects.setProjectBoardTitle(PROJECT, fixtureBoard.id, "Primary bath fixtures");
  const declared = await projects.createCustomProjectBoard(PROJECT, {
    unitType: "Penthouse",
    roomLabel: "Primary Bath — Scheme B",
    collageType: "bathroom_fixture_collage",
    isolateScope: true,
  });
  const duplicate = await projects.duplicateProjectBoard(PROJECT, fixtureBoard.id);
  await projects.addProjectRow(
    PROJECT,
    { itemName: "Towel Bar", unitType: "Penthouse", roomType: "Primary Bath", costCode: "10 28" },
    { localOnly: true },
  );
  project = await projects.getProject(PROJECT);
  const kitchen = project.preview.boards.find((board) => board.roomLabel === "Kitchen");
  if (kitchen) await projects.setProjectBoardExcluded(PROJECT, kitchen.id, true);
  await projects.excludeProjectBoardsBulk(PROJECT, [declared.boardId]);
  await projects.restoreProjectBoardsBulk(PROJECT, [declared.boardId]);
  await projects.excludeEmptyProjectBoards(PROJECT);
  assert.ok(duplicate.boardId);

  assert.deepEqual(sheetWrites(from), []);
  // And nothing at all went anywhere but Smartsheet's API.
  assert.deepEqual([...new Set(requests.slice(from).map((entry) => entry.host))].filter((host) => host !== "api.smartsheet.com"), []);
});

test("a refresh re-reads the sheet and keeps every edit on top", async () => {
  const before = await projects.getProject(PROJECT);
  const from = requests.length;
  const refreshed = await projects.refreshProject(PROJECT);
  assert.ok(requests.slice(from).some((entry) => entry.method === "GET" && entry.path === `/2.0/sheets/${SHEET_ID}`));
  assert.deepEqual(sheetWrites(from), []);
  assert.deepEqual(refreshed.edits, before.edits);
  assert.equal(refreshed.rows.find((row) => row.itemName.startsWith("Rain Shower Head")).itemName, "Rain Shower Head, 12in");
  assert.ok(refreshed.rows.some((row) => row.itemName === "Towel Bar"), "the local row survives");
  assert.equal(refreshed.rows.some((row) => row.itemName === "Wall Tile"), false, "the removed row stays removed");
  assert.ok(Object.keys(refreshed.edits.customBoards).length >= 2);
  assert.ok(Object.values(refreshed.edits.boardTitles).includes("Primary bath fixtures"));
  assert.deepEqual(
    refreshed.preview.boards.map((board) => board.id).sort(),
    before.preview.boards.map((board) => board.id).sort(),
  );
});

test("adding a row is the one write: one POST to the sheet's rows, with the sheet token", async () => {
  const from = requests.length;
  const result = await projects.addProjectRow(PROJECT, {
    [String(ID["Primary Column"])]: "Robe Hook",
    [String(ID["Unit Type"])]: "Penthouse",
    [String(ID["Room Type"])]: "Primary Bath",
  });
  const writes = sheetWrites(from);
  assert.deepEqual(writes.map((entry) => [entry.method, entry.path]), [["POST", `/2.0/sheets/${SHEET_ID}/rows`]]);
  assert.equal(writes[0].authorization, "Bearer sheet-token");
  assert.equal(result.added.rowId, "299");
});

test("a bad pin is refused before the sheet is written", async () => {
  const from = requests.length;
  await assert.rejects(
    projects.addProjectRow(
      PROJECT,
      { [String(ID["Primary Column"])]: "Soap Dish", [String(ID["Unit Type"])]: "Penthouse", [String(ID["Room Type"])]: "Primary Bath" },
      { pin: { collageType: "not_a_board", slotId: "nowhere" } },
    ),
  );
  assert.deepEqual(sheetWrites(from), []);
});
