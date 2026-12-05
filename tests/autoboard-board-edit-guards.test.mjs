// Two edits that used to change more than they said.
//
// Declaring a board (createCustomProjectBoard) stores an upsert that also
// clears a removal, so a declaration whose id matched a board the project
// already has silently took that board over, and one matching a removed board
// silently brought it back. Both are refused now, the second pointing at the
// Removed boards list; duplicating picks an id no board has, removed ones
// included; restoring a removed declared board still works.
//
// Moving a row (moveProjectRow) wrote the target board's room as the row's
// room. For the unit-wide lighting board that room is "All Rooms", so a
// fixture moved there lost its real room. A move onto a unit-wide lighting
// board (untiered or a tier's) now pins it and keeps its room; a move onto an
// alternate lighting scheme still takes the scheme's label (it is isolated by
// room label); a move within the row's own room is a pin only; a move to
// another room writes the room, as before. None of it writes to the sheet.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

installWorkerEnv({
  DB: createFakeD1(),
  OUTPUTS: createFakeR2(),
  SMARTSHEET_ACCESS_TOKEN: { get: async () => "sheet-token" },
});

const SHEET_ID = "5555555555555555";
const COLUMNS = [
  { id: 11, title: "Cost Code" },
  { id: 12, title: "Unit Type" },
  { id: 13, title: "Room Type" },
  { id: 14, title: "Primary Column", primary: true },
  { id: 15, title: "SKU" },
];
const ID = Object.fromEntries(COLUMNS.map((column) => [column.title, column.id]));
function sheetRow(id, unit, room, costCode, name) {
  const values = { "Primary Column": name, "Unit Type": unit, "Room Type": room, "Cost Code": costCode, SKU: `S-${id}` };
  return { id, rowNumber: id, cells: Object.entries(values).map(([title, value]) => ({ columnId: ID[title], value, displayValue: String(value) })) };
}
const SHEET = {
  id: Number(SHEET_ID),
  name: "Finish schedule",
  columns: COLUMNS,
  rows: [
    sheetRow(301, "Penthouse", "Primary Bath", "11 45", "Odin Faucet"),
    sheetRow(302, "Penthouse", "Primary Bath", "11 45", "Rain Shower Head"),
    sheetRow(303, "Penthouse", "Primary Bath", "09 30", "Wall Tile"),
    sheetRow(304, "Penthouse", "Primary Bath", "09 30", "Floor Tile"),
    // Not a light fixture by the rules: it reaches a lighting board only by a move.
    sheetRow(305, "Penthouse", "Primary Bath", "10 28", "Illuminated Mirror"),
    sheetRow(306, "Penthouse", "Primary Bath", "26 51", "Bath Sconce"),
    sheetRow(307, "Penthouse", "Kitchen", "11 30", "Range Hood"),
    sheetRow(308, "Penthouse", "Kitchen", "06 40", "Quartz Countertop"),
    sheetRow(309, "Penthouse", "Kitchen", "26 51", "Island Pendant"),
    // A room only Penthouse has.
    sheetRow(310, "Penthouse", "Powder", "26 51", "Powder Sconce"),
    sheetRow(311, "Penthouse", "Powder", "11 45", "Powder Faucet"),
    // A unit whose fixtures carry Good/Better/Best tags: three lighting boards.
    sheetRow(401, "Simplex", "Kitchen", "11 30", "Range Hood"),
    sheetRow(402, "Simplex", "Kitchen", "06 40", "Quartz Countertop"),
    sheetRow(403, "Simplex", "Kitchen", "26 51", "Globe Pendant - GOOD"),
    sheetRow(404, "Simplex", "Kitchen", "26 51", "Globe Pendant - BETTER"),
    sheetRow(405, "Simplex", "Kitchen", "26 51", "Globe Pendant - BEST"),
    sheetRow(406, "Simplex", "Primary Bath", "11 45", "Vanity Faucet"),
    sheetRow(407, "Simplex", "Primary Bath", "10 28", "Illuminated Mirror"),
  ],
};

const requests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method ?? "GET").toUpperCase();
  requests.push({ method, host: url.host, path: url.pathname });
  if (url.host === "api.smartsheet.com" && method === "GET" && url.pathname === `/2.0/sheets/${SHEET_ID}`) {
    return Response.json(SHEET);
  }
  return new Response("unexpected", { status: 500 });
};

const projects = await import("../app/lib/autoboard-projects.ts");
const { PATCH: projectRoute } = await import("../app/api/autoboard/projects/[id]/route.ts");
const { PATCH: rowRoute } = await import("../app/api/autoboard/projects/[id]/rows/[rowId]/route.ts");

let projectCount = 0;
async function newProject() {
  projectCount += 1;
  return projects.createProject({ name: `Guards ${projectCount}`, sheetId: SHEET_ID });
}

function boardOf(project, predicate) {
  const board = project.preview.boards.find(predicate);
  assert.ok(board, "board exists");
  return board;
}

function rowOf(project, rowId) {
  const row = project.rows.find((entry) => entry.rowId === rowId);
  assert.ok(row, rowId);
  return row;
}

function boardsHolding(project, rowId) {
  return project.preview.boards.filter((board) => board.slots.some((slot) => slot.rowId === rowId)).map((board) => board.id).sort();
}

const unitWideLighting = (unit, roomLabel = "All Rooms") => (board) =>
  board.unitType === unit && board.collageType === "lighting_collage" && board.roomLabel === roomLabel;

function patchProject(projectId, body) {
  return projectRoute(
    new Request(`http://localhost/api/autoboard/projects/${projectId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: projectId }) },
  );
}

// The body the review board sends for Move… (ReviewBoards.tsx moveRow).
async function moveLikeTheClient(project, rowId, board, slotId) {
  const existing = project.edits.overrides[rowId] ?? {};
  const response = await rowRoute(
    new Request(`http://localhost/api/autoboard/projects/${project.id}/rows/${rowId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        override: { ...existing, unitType: board.unitType, roomType: board.roomLabel },
        pin: { collageType: board.collageType, slotId },
      }),
    }),
    { params: Promise.resolve({ id: project.id, rowId }) },
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  return body.project;
}

// --- declaring a board ------------------------------------------------------

test("declaring a board the project already builds is refused and changes nothing", async () => {
  const project = await newProject();
  const automatic = boardOf(project, (board) => board.id === "penthouse-primary-bath-fixture" || (board.unitType === "Penthouse" && board.roomLabel === "Primary Bath" && board.collageType === "bathroom_fixture_collage"));
  await assert.rejects(
    projects.createCustomProjectBoard(project.id, {
      unitType: "Penthouse",
      roomLabel: "Primary Bath",
      collageType: "bathroom_fixture_collage",
      title: "Taken over",
    }),
    /Penthouse · Primary Bath already has this board \(".+"\)\. Name an alternate/,
  );
  await assert.rejects(
    projects.createCustomProjectBoard(project.id, { unitType: "Penthouse", collageType: "lighting_collage" }),
    /already has this board/,
  );
  const after = await projects.getProject(project.id);
  assert.deepEqual(after.edits.customBoards, {});
  assert.deepEqual(after.edits.boardTitles, {});
  assert.equal(boardOf(after, (board) => board.id === automatic.id).title, automatic.title);
});

test("declaring a board the project already declared is refused", async () => {
  const project = await newProject();
  const first = await projects.createCustomProjectBoard(project.id, {
    unitType: "Penthouse",
    roomLabel: "Primary Bath — Scheme B",
    collageType: "bathroom_fixture_collage",
    title: "Scheme B",
  });
  await assert.rejects(
    projects.createCustomProjectBoard(project.id, {
      unitType: "Penthouse",
      roomLabel: "Primary Bath — Scheme B",
      collageType: "bathroom_fixture_collage",
      title: "Overwritten",
    }),
    /already has this board \("Scheme B"\)/,
  );
  const after = await projects.getProject(project.id);
  assert.equal(after.edits.customBoards[first.boardId].title, "Scheme B");
});

test("declaring a removed board is refused and points at the Removed boards list; restore still works", async () => {
  const project = await newProject();
  // A removed automatic board.
  const tile = boardOf(
    project,
    (board) => board.unitType === "Penthouse" && board.roomLabel === "Primary Bath" && board.collageType === "bathroom_tile_collage",
  );
  await projects.setProjectBoardExcluded(project.id, tile.id, true);
  await assert.rejects(
    projects.createCustomProjectBoard(project.id, { unitType: "Penthouse", roomLabel: "Primary Bath", collageType: "bathroom_tile_collage" }),
    /already has this board, removed \(".+"\)\. Restore it from the Removed boards list/,
  );

  // A removed declared board.
  const declared = await projects.createCustomProjectBoard(project.id, {
    unitType: "Penthouse",
    roomLabel: "Primary Bath — Scheme C",
    collageType: "bathroom_fixture_collage",
    title: "Scheme C",
  });
  await projects.excludeProjectBoardsBulk(project.id, [declared.boardId]);
  await assert.rejects(
    projects.createCustomProjectBoard(project.id, {
      unitType: "Penthouse",
      roomLabel: "Primary Bath — Scheme C",
      collageType: "bathroom_fixture_collage",
      title: "Revived",
    }),
    /removed \("Scheme C"\)\. Restore it from the Removed boards list/,
  );
  let after = await projects.getProject(project.id);
  const removedIds = after.edits.removedBoards.map((board) => board.id);
  assert.ok(removedIds.includes(tile.id), "still removed");
  assert.ok(removedIds.includes(declared.boardId), "still removed");
  assert.equal(after.preview.boards.some((board) => board.id === declared.boardId), false);

  // The Removed boards list brings both back as they were.
  after = await projects.restoreProjectBoardsBulk(project.id, [tile.id, declared.boardId]);
  assert.equal(boardOf(after, (board) => board.id === declared.boardId).title, "Scheme C");
  assert.ok(after.preview.boards.some((board) => board.id === tile.id));
});

test("the createBoard action answers a refusal as a readable 400", async () => {
  const project = await newProject();
  const response = await patchProject(project.id, {
    action: "createBoard",
    board: { unitType: "Penthouse", roomLabel: "Kitchen", collageType: "appliance_collage" },
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /Penthouse · Kitchen already has this board/);

  const created = await patchProject(project.id, {
    action: "createBoard",
    board: { unitType: "Penthouse", roomLabel: "Kitchen — Scheme B", collageType: "appliance_collage" },
  });
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.ok, true);
  assert.equal(typeof createdBody.boardId, "string");
  assert.ok(createdBody.project.preview.boards.some((board) => board.id === createdBody.boardId));
});

test("duplicating picks an alternate no board has, removed ones included, and refuses a taken label", async () => {
  const project = await newProject();
  const source = boardOf(project, (board) => board.unitType === "Penthouse" && board.collageType === "bathroom_fixture_collage" && board.roomLabel === "Primary Bath");
  const alt1 = await projects.duplicateProjectBoard(project.id, source.id);
  const alt2 = await projects.duplicateProjectBoard(project.id, source.id);
  assert.equal(boardOf(alt2.project, (board) => board.id === alt1.boardId).roomLabel, "Primary Bath — Alt 1");
  assert.equal(boardOf(alt2.project, (board) => board.id === alt2.boardId).roomLabel, "Primary Bath — Alt 2");

  await projects.excludeProjectBoardsBulk(project.id, [alt1.boardId]);
  const alt3 = await projects.duplicateProjectBoard(project.id, source.id);
  assert.equal(boardOf(alt3.project, (board) => board.id === alt3.boardId).roomLabel, "Primary Bath — Alt 3", "removed Alt 1 is skipped");
  assert.equal(alt3.project.preview.boards.some((board) => board.id === alt1.boardId), false, "and stays removed");

  await assert.rejects(projects.duplicateProjectBoard(project.id, source.id, { roomSuffix: "Alt 1" }), /removed .*Removed boards list/);
  await assert.rejects(projects.duplicateProjectBoard(project.id, source.id, { roomSuffix: "Alt 2" }), /already has this board \(/);
  const named = await projects.duplicateProjectBoard(project.id, source.id, { roomSuffix: "Scheme D" });
  assert.equal(boardOf(named.project, (board) => board.id === named.boardId).roomLabel, "Primary Bath — Scheme D");
});

// --- moving a row -----------------------------------------------------------

test("a move onto the unit-wide lighting board pins the row and keeps its room, exactly like the pin", async () => {
  const moved = await newProject();
  const pinned = await newProject();
  const from = requests.length;
  const lighting = boardOf(moved, unitWideLighting("Penthouse"));
  const roomBoardsBefore = moved.preview.boards.filter((board) => board.unitType === "Penthouse" && board.roomLabel === "Primary Bath").map((board) => board.id).sort();

  const after = await moveLikeTheClient(moved, "305", lighting, "light_fixture");
  const mirror = rowOf(after, "305");
  assert.equal(mirror.roomLabel, "Primary Bath");
  assert.equal(mirror.unitType, "Penthouse");
  assert.equal(after.edits.overrides["305"], undefined, "no override written");
  assert.deepEqual(after.edits.pins["305"], { collageType: "lighting_collage", slotId: "light_fixture" });
  const onLighting = boardOf(after, (board) => board.id === lighting.id).slots.find((slot) => slot.rowId === "305");
  assert.ok(onLighting, "on the lighting board");
  assert.match(onLighting.role, /^Primary Bath /, "its role still names its room");
  assert.deepEqual(
    after.preview.boards.filter((board) => board.unitType === "Penthouse" && board.roomLabel === "Primary Bath").map((board) => board.id).sort(),
    roomBoardsBefore,
    "its room keeps its boards",
  );
  assert.equal(after.preview.boards.some((board) => board.roomLabel === "All Rooms" && board.collageType !== "lighting_collage"), false);

  // The same result as the plain pin.
  const viaPin = await projects.setProjectRowPin(pinned.id, "305", { collageType: "lighting_collage", slotId: "light_fixture" });
  const shape = (project) => project.preview.boards.map((board) => [board.id, board.slots.map((slot) => [slot.slotId, slot.rowId, slot.role])]);
  assert.deepEqual(shape(after), shape(viaPin));

  assert.deepEqual(requests.slice(from).filter((entry) => entry.method !== "GET"), [], "no sheet write");
});

test("a move onto a Good/Better/Best lighting board keeps the room too", async () => {
  const project = await newProject();
  const good = boardOf(project, unitWideLighting("Simplex", "All Rooms — Good"));
  const after = await moveLikeTheClient(project, "407", good, "light_fixture");
  assert.equal(rowOf(after, "407").roomLabel, "Primary Bath");
  assert.equal(after.edits.overrides["407"], undefined);
  assert.ok(boardsHolding(after, "407").includes(good.id));
});

// A deliberate reading of "leave unit type and room alone": without the unit
// change the row would stay in its own unit and land on that unit's lighting
// board, not the one chosen. The cost: the row's room comes with it, so a room
// the target unit lacks gets boards there.
test("a move onto another unit's lighting board changes the unit, not the room", async () => {
  let project = await newProject();
  const good = boardOf(project, unitWideLighting("Simplex", "All Rooms — Good"));
  project = await moveLikeTheClient(project, "306", good, "light_fixture");
  const sconce = rowOf(project, "306");
  assert.equal(sconce.unitType, "Simplex");
  assert.equal(sconce.roomLabel, "Primary Bath");
  assert.deepEqual(project.edits.overrides["306"], { unitType: "Simplex" });
  assert.ok(boardsHolding(project, "306").includes(good.id));

  // Powder is a room Simplex does not have: it gets Powder boards, and the
  // row leaves Penthouse's.
  assert.equal(project.preview.boards.some((board) => board.unitType === "Simplex" && board.roomLabel === "Powder"), false);
  project = await moveLikeTheClient(project, "310", good, "light_fixture");
  assert.equal(rowOf(project, "310").roomLabel, "Powder");
  assert.ok(project.preview.boards.some((board) => board.unitType === "Simplex" && board.roomLabel === "Powder"));
  assert.equal(
    boardsHolding(project, "310").some((boardId) => boardId.startsWith("penthouse-")),
    false,
  );
});

test("an alternate lighting scheme takes the scheme's label; moving back restores the real room", async () => {
  let project = await newProject();
  const alt = await projects.createCustomProjectBoard(project.id, {
    unitType: "Penthouse",
    roomLabel: "All Rooms — Alt 1",
    collageType: "lighting_collage",
  });
  project = alt.project;
  const altBoard = boardOf(project, (board) => board.id === alt.boardId);
  project = await moveLikeTheClient(project, "305", altBoard, "light_fixture");
  assert.equal(rowOf(project, "305").roomLabel, "All Rooms — Alt 1");
  assert.deepEqual(boardsHolding(project, "305"), [alt.boardId]);

  const unitWide = boardOf(project, unitWideLighting("Penthouse"));
  project = await moveLikeTheClient(project, "305", unitWide, "light_fixture");
  assert.equal(rowOf(project, "305").roomLabel, "Primary Bath");
  assert.equal(project.edits.overrides["305"], undefined);
  assert.ok(boardsHolding(project, "305").includes(unitWide.id));
});

test("a duplicate's copy, which has no room of its own, takes the board's scope as before", async () => {
  let project = await newProject();
  const lighting = boardOf(project, unitWideLighting("Penthouse"));
  const dup = await projects.duplicateProjectBoard(project.id, lighting.id);
  project = dup.project;
  const copy = boardOf(project, (board) => board.id === dup.boardId).slots[0];
  assert.ok(copy.rowId.startsWith("manual-"));
  assert.equal(rowOf(project, copy.rowId).roomLabel, "All Rooms — Alt 1");
  project = await moveLikeTheClient(project, copy.rowId, boardOf(project, (board) => board.id === lighting.id), "light_fixture");
  assert.equal(rowOf(project, copy.rowId).roomLabel, "All Rooms");
  assert.ok(boardsHolding(project, copy.rowId).includes(lighting.id));
});

test("a move within the row's own room is a pin only; a move to another room writes the room", async () => {
  let project = await newProject();
  const bathFixtures = boardOf(project, (board) => board.unitType === "Penthouse" && board.roomLabel === "Primary Bath" && board.collageType === "bathroom_fixture_collage");
  const slotId = bathFixtures.slots.find((slot) => slot.rowId === "301")?.slotId ?? bathFixtures.unfilledSlots[0].slotId;

  project = await moveLikeTheClient(project, "303", bathFixtures, slotId);
  assert.equal(project.edits.overrides["303"], undefined, "same room: no override");
  assert.deepEqual(project.edits.pins["303"], { collageType: "bathroom_fixture_collage", slotId });
  assert.equal(rowOf(project, "303").roomLabel, "Primary Bath");

  project = await moveLikeTheClient(project, "307", bathFixtures, slotId);
  assert.deepEqual(project.edits.overrides["307"], { roomType: "Primary Bath" }, "another room: the room is written");
  assert.equal(rowOf(project, "307").roomLabel, "Primary Bath");

  // Back to the room the sheet gives it: the room override goes.
  const kitchen = boardOf(project, (board) => board.unitType === "Penthouse" && board.roomLabel === "Kitchen" && board.collageType === "appliance_collage");
  project = await moveLikeTheClient(project, "307", kitchen, kitchen.unfilledSlots[0]?.slotId ?? kitchen.slots[0].slotId);
  assert.equal(project.edits.overrides["307"], undefined, "back home: no override left");
  assert.equal(rowOf(project, "307").roomLabel, "Kitchen");
});

test("a move keeps the row's other corrections", async () => {
  let project = await newProject();
  project = await projects.setProjectRowOverride(project.id, "305", { itemName: "Illuminated Mirror, 30in" });
  project = await moveLikeTheClient(project, "305", boardOf(project, unitWideLighting("Penthouse")), "light_fixture");
  assert.deepEqual(project.edits.overrides["305"], { itemName: "Illuminated Mirror, 30in" });
  assert.equal(rowOf(project, "305").roomLabel, "Primary Bath");
});

test("none of these edits wrote to the sheet", () => {
  assert.ok(requests.length > 0);
  assert.deepEqual(requests.filter((entry) => entry.method !== "GET"), []);
  assert.deepEqual([...new Set(requests.map((entry) => entry.host))], ["api.smartsheet.com"]);
});
