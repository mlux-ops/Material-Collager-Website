// Removing a board keeps its rows: they still count toward any other board
// they belong to. A row in an ISOLATED declared scope (an alternate scheme
// made by duplicating a board) belongs to no automatic board, so when that
// scheme's board is removed the row would sit on no board and in no gap list.
// Such rows are reported as not placed instead, in both the preview and the
// built boards' gaps, and go back on the board when it is restored. Rows of a
// removed AUTOMATIC board keep the behaviour they always had.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

installWorkerEnv({ DB: createFakeD1(), OUTPUTS: createFakeR2() });
const projects = await import("../app/lib/autoboard-projects.ts");
const photos = await import("../app/lib/autoboard-photos.ts");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";

async function projectWithScheme() {
  const project = await projects.createBlankProject({ name: "Schemes" });
  for (const itemName of ["Odin Faucet", "Rain Shower Head"]) {
    const added = await projects.addProjectRow(project.id, {
      itemName,
      unitType: "Penthouse",
      roomType: "Primary Bath",
      costCode: "11 45",
    });
    const photo = await photos.ingestUploadedPhoto(project.id, added.added.rowId, {
      mimeType: "image/png",
      dataBase64: TINY_PNG_BASE64,
    });
    await photos.setPhotoStatus(photo.id, "selected");
  }
  const original = (await projects.getProject(project.id)).preview.boards.find(
    (board) => board.collageType === "bathroom_fixture_collage",
  );
  assert.ok(original);
  const duplicate = await projects.duplicateProjectBoard(project.id, original.id);
  const detail = await projects.getProject(project.id);
  const scheme = detail.preview.boards.find((board) => board.id === duplicate.boardId);
  assert.ok(scheme, "the scheme's board is shown");
  return {
    projectId: project.id,
    originalId: original.id,
    originalRowIds: original.slots.map((slot) => slot.rowId).sort(),
    schemeId: scheme.id,
    schemeRowIds: scheme.slots.map((slot) => slot.rowId).sort(),
  };
}

function unplacedIds(entries) {
  return entries.map((entry) => entry.rowId).sort();
}

test("removing an isolated scheme's board lists its rows as not placed, in the preview and the built gaps", async () => {
  const { projectId, schemeId, schemeRowIds, originalRowIds } = await projectWithScheme();
  assert.equal(schemeRowIds.length, 2);

  await projects.setProjectBoardExcluded(projectId, schemeId, true);
  const project = await projects.getProject(projectId);
  assert.equal(project.preview.boards.some((board) => board.id === schemeId), false);
  assert.deepEqual(unplacedIds(project.preview.unmapped), schemeRowIds);
  // The original board's rows are still on their board, not listed.
  assert.equal(project.preview.unmapped.some((entry) => originalRowIds.includes(entry.rowId)), false);

  const { boards, gaps } = await projects.buildProjectBoards(project);
  assert.equal(boards.some((board) => board.id === schemeId), false);
  assert.deepEqual(unplacedIds(gaps.unmappedItems), schemeRowIds);
});

test("restoring the scheme's board puts its rows back on it and clears them from not placed", async () => {
  const { projectId, schemeId, schemeRowIds } = await projectWithScheme();
  await projects.setProjectBoardExcluded(projectId, schemeId, true);
  await projects.setProjectBoardExcluded(projectId, schemeId, false);
  const project = await projects.getProject(projectId);
  const scheme = project.preview.boards.find((board) => board.id === schemeId);
  assert.deepEqual(scheme.slots.map((slot) => slot.rowId).sort(), schemeRowIds);
  assert.deepEqual(project.preview.unmapped, []);
  const { gaps } = await projects.buildProjectBoards(project);
  assert.deepEqual(gaps.unmappedItems, []);
});

test("removing an automatic board does not list its rows as not placed", async () => {
  const { projectId, originalId } = await projectWithScheme();
  await projects.setProjectBoardExcluded(projectId, originalId, true);
  const project = await projects.getProject(projectId);
  assert.equal(project.preview.boards.some((board) => board.id === originalId), false);
  assert.deepEqual(project.preview.unmapped, []);
  const { gaps } = await projects.buildProjectBoards(project);
  assert.deepEqual(gaps.unmappedItems, []);
});

test("a stored declaration that no longer validates is skipped on read, not fatal", async () => {
  const { projectId } = await projectWithScheme();
  const { ensureRowEditStorage } = await import("../app/lib/autoboard-row-edits.ts");
  const DB = await ensureRowEditStorage();
  await DB.prepare("INSERT INTO autoboard_row_edits (project_id, row_id, kind, payload_json, created_at) VALUES (?, ?, 'custom_board', ?, ?)")
    .bind(projectId, "broken-board", JSON.stringify({ unitType: "", roomLabel: "", collageType: "not_a_board" }), Date.now())
    .run();
  const project = await projects.getProject(projectId);
  assert.equal(Object.keys(project.edits.customBoards).includes("broken-board"), false);
  assert.ok(project.preview.boards.length > 0);
});
