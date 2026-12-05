// A database created and filled by the build before custom boards, render
// lifecycle and autofill (origin/main as of this port) keeps working here,
// with NO schema change.
//
// The tables below are created with that build's DDL, verbatim, and filled
// with rows in the shapes it wrote. Everything new rides on what was already
// there: new `kind` values in autoboard_row_edits (override, board_title,
// custom_board) and new `status` values in autoboard_renders (pending,
// failed), both plain TEXT columns. The test ends by checking every table's
// stored definition is exactly what it was before.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";
const TINY_PNG = Uint8Array.from(atob(TINY_PNG_BASE64), (character) => character.charCodeAt(0));

const HEAD_DDL = `
CREATE TABLE IF NOT EXISTS autoboard_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sheet_id TEXT NOT NULL,
    source TEXT NOT NULL,
    filter_json TEXT NOT NULL,
    rows_json TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS autoboard_projects_updated ON autoboard_projects (updated_at DESC);
CREATE TABLE IF NOT EXISTS autoboard_photos (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    r2_key TEXT NOT NULL,
    source TEXT NOT NULL,
    source_url TEXT,
    content_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'candidate',
    created_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS autoboard_photos_row ON autoboard_photos (project_id, row_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS autoboard_photos_dedupe ON autoboard_photos (project_id, row_id, sha256);
CREATE TABLE IF NOT EXISTS autoboard_board_state (
    project_id TEXT NOT NULL,
    board_id TEXT NOT NULL,
    instruction TEXT NOT NULL DEFAULT '',
    hero_item_id TEXT,
    quality TEXT,
    background TEXT,
    notes_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, board_id)
  );
CREATE TABLE IF NOT EXISTS autoboard_renders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    board_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    variant TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'candidate',
    r2_key TEXT NOT NULL,
    selection_hash TEXT NOT NULL,
    render_options_hash TEXT NOT NULL,
    quality TEXT NOT NULL,
    background TEXT NOT NULL,
    cost_usd REAL,
    created_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS autoboard_renders_board ON autoboard_renders (project_id, board_id, created_at);
CREATE TABLE IF NOT EXISTS autoboard_row_edits (
    project_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, row_id, kind)
  );
CREATE INDEX IF NOT EXISTS autoboard_row_edits_project ON autoboard_row_edits (project_id, created_at);
`;

const DB = createFakeD1();
const OUTPUTS = createFakeR2();
installWorkerEnv({ DB, OUTPUTS });
DB.sqlite.exec(HEAD_DDL);

function schema() {
  return DB.sqlite
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'autoboard_%' ORDER BY name")
    .all()
    .map((row) => ({ ...row }));
}
const schemaBefore = schema();

// Rows as the previous build stored them.
const PROJECT = "p-head";
const headRows = [
  { rowId: "101", status: "", unitType: "Penthouse", roomLabel: "Primary Bath", roomOriginal: "Primary Bath", costCode: "11 45", itemName: "Odin Faucet", sku: "BR-1", qty: 1, reference: "" },
  { rowId: "102", status: "", unitType: "Penthouse", roomLabel: "Primary Bath", roomOriginal: "Primary Bath", costCode: "11 45", itemName: "Rain Shower Head", sku: "BR-2", qty: 1, reference: "" },
  { rowId: "103", status: "", unitType: "Penthouse", roomLabel: "Primary Bath", roomOriginal: "Primary Bath", costCode: "09 30", itemName: "Wall Tile", sku: "T-1", qty: 1, reference: "" },
];
const insert = (sql, ...args) => DB.sqlite.prepare(sql).run(...args);
insert(
  "INSERT INTO autoboard_projects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  PROJECT, "Head project", "", "imported rows", "{}", JSON.stringify(headRows), JSON.stringify({ boards: [], unmapped: [] }), 1, 1,
);
insert(
  "INSERT INTO autoboard_row_edits VALUES (?, ?, ?, ?, ?)",
  PROJECT, "102", "pin", JSON.stringify({ collageType: "bathroom_fixture_collage", slotId: "shower_head" }), 2,
);
insert(
  "INSERT INTO autoboard_row_edits VALUES (?, ?, ?, ?, ?)",
  PROJECT, "penthouse-primary-bath-tile", "excluded_board",
  JSON.stringify({ id: "penthouse-primary-bath-tile", title: "Tile", unitType: "Penthouse", roomLabel: "Primary Bath", kindLabel: "Tile Collage" }), 3,
);
for (const rowId of ["101", "102"]) {
  const key = `autoboard/${PROJECT}/${rowId}/photo-${rowId}`;
  await OUTPUTS.put(key, TINY_PNG, { httpMetadata: { contentType: "image/png" } });
  insert(
    "INSERT INTO autoboard_photos VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    `photo-${rowId}`, PROJECT, rowId, key, "upload", null, "image/png", TINY_PNG.length, 2, 2, `sha-${rowId}`, "selected", 4,
  );
}
insert(
  "INSERT INTO autoboard_board_state VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  PROJECT, "penthouse-primary-bath-fixture", "Warm brass throughout.", null, "medium", null, "{}", 5,
);
for (const [id, status] of [["render-head-a", "candidate"], ["render-head-b", "picked"]]) {
  const key = `autoboard/renders/${PROJECT}/penthouse-primary-bath-fixture/${id}.png`;
  await OUTPUTS.put(key, TINY_PNG, { httpMetadata: { contentType: "image/png" } });
  insert(
    "INSERT INTO autoboard_renders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id, PROJECT, "penthouse-primary-bath-fixture", "draft", "A", status, key, "old-selection", "old-options", "low", "opaque", 0.03, 6,
  );
}

const projects = await import("../app/lib/autoboard-projects.ts");
const renders = await import("../app/lib/autoboard-renders.ts");

test("a project stored by the previous build reads, with its pins, removed boards and state", async () => {
  const project = await projects.getProject(PROJECT);
  assert.equal(project.rows.length, 3);
  assert.deepEqual(project.edits.pins, { 102: { collageType: "bathroom_fixture_collage", slotId: "shower_head" } });
  assert.deepEqual(project.edits.removedBoards.map((entry) => entry.id), ["penthouse-primary-bath-tile"]);
  assert.deepEqual(project.edits.overrides, {});
  assert.deepEqual(project.edits.boardTitles, {});
  assert.deepEqual(project.edits.customBoards, {});
  assert.equal(project.preview.boards.some((board) => board.id === "penthouse-primary-bath-tile"), false);

  const { boards } = await projects.buildProjectBoards(project);
  const fixture = boards.find((board) => board.id === "penthouse-primary-bath-fixture");
  assert.ok(fixture);
  assert.equal(fixture.state.quality, "medium");
  assert.equal(fixture.state.instruction, "Warm brass throughout.");
  assert.deepEqual(fixture.items.map((item) => item.rowId).sort(), ["101", "102"]);
});

test("renders stored by the previous build list as image-holding, and can still be picked", async () => {
  const listed = await renders.listRenders(PROJECT);
  assert.deepEqual(
    listed.map((render) => [render.id, render.status, render.hasImage]).sort(),
    [["render-head-a", "candidate", true], ["render-head-b", "picked", true]],
  );
  const picked = await renders.setRenderStatus("render-head-a", "picked");
  assert.equal(picked.status, "picked");
  assert.equal((await renders.getRenderObject("render-head-a")).size, TINY_PNG.length);
});

test("a new render records pending and lands as a candidate in the previous build's table", async () => {
  let statusDuringCall;
  const outcome = await projects.renderProjectBoard(PROJECT, "penthouse-primary-bath-fixture", { kind: "confirm" }, {
    origin: "http://localhost",
    generate: async () => {
      statusDuringCall = DB.sqlite
        .prepare("SELECT status FROM autoboard_renders WHERE project_id = ? AND kind = 'confirm'")
        .get(PROJECT)?.status;
      return Response.json({ ok: true, imageBase64: TINY_PNG_BASE64, mimeType: "image/png" });
    },
  });
  assert.equal(statusDuringCall, "pending");
  assert.equal(outcome.render.status, "candidate");
  // Its layout source was the previous build's picked draft.
  assert.equal(outcome.render.variant, "A");
});

test("new edit kinds are stored in the previous build's row-edits table and read back", async () => {
  await projects.setProjectRowOverride(PROJECT, "101", { itemName: "Odin Faucet, brushed brass" });
  await projects.setProjectBoardTitle(PROJECT, "penthouse-primary-bath-fixture", "Primary bath fixtures");
  const created = await projects.createCustomProjectBoard(PROJECT, {
    unitType: "Penthouse",
    roomLabel: "Primary Bath — Scheme B",
    collageType: "bathroom_fixture_collage",
    isolateScope: true,
  });
  const project = await projects.getProject(PROJECT);
  assert.equal(project.rows.find((row) => row.rowId === "101").itemName, "Odin Faucet, brushed brass");
  assert.equal(project.edits.boardTitles["penthouse-primary-bath-fixture"], "Primary bath fixtures");
  assert.ok(project.edits.customBoards[created.boardId]);
  const kinds = DB.sqlite
    .prepare("SELECT DISTINCT kind FROM autoboard_row_edits WHERE project_id = ? ORDER BY kind")
    .all(PROJECT)
    .map((row) => row.kind);
  assert.deepEqual(kinds, ["board_title", "custom_board", "excluded_board", "override", "pin"]);
});

test("no table definition changed", () => {
  assert.deepEqual(schema(), schemaBefore);
});
