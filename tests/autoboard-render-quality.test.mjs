// A render's quality is the board's, never a one-off override.
//
// renderProjectBoard saves a requested quality to the board FIRST when it
// changes what the board would render that stage at, then renders from what
// was saved. So the render's recorded options hash is the board's own and the
// render is current the moment it lands, a failed save renders nothing, and a
// request that changes nothing writes nothing. A final is never below high.
//
// "Current" is judged the way the review board judges it: the render's
// selection hash against the board's, and its options hash against the
// board's saved options resolved for the render's own stage.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";

let failStateSave = false;
const statements = [];
const DB = createFakeD1({
  beforeStatement: async (_kind, sql) => {
    statements.push(sql);
  },
  onBatchStatement: (sql) => {
    if (failStateSave && /UPDATE autoboard_board_state/.test(sql)) throw new Error("state save refused");
  },
});
installWorkerEnv({ DB, OUTPUTS: createFakeR2() });

const projects = await import("../app/lib/autoboard-projects.ts");
const photos = await import("../app/lib/autoboard-photos.ts");
const boardState = await import("../app/lib/autoboard-board-state.ts");
const { renderOptionsHash, resolveRenderOptions } = await import("../app/lib/autoboard/render-options.ts");

let fixtureCount = 0;

async function projectWithBoard() {
  fixtureCount += 1;
  const project = await projects.createBlankProject({ name: `Quality ${fixtureCount}` });
  let rowId = "";
  for (const itemName of ["Odin Faucet", "Rain Shower Head"]) {
    const added = await projects.addProjectRow(project.id, {
      itemName,
      unitType: "Penthouse",
      roomType: "Primary Bath",
      costCode: "11 45",
    });
    rowId ||= added.added.rowId;
    const photo = await photos.ingestUploadedPhoto(project.id, added.added.rowId, {
      mimeType: "image/png",
      dataBase64: TINY_PNG_BASE64,
    });
    await photos.setPhotoStatus(photo.id, "selected");
  }
  const board = (await builtBoards(project.id)).find((entry) => entry.items.some((item) => item.rowId === rowId));
  assert.ok(board);
  return { projectId: project.id, boardId: board.id };
}

async function builtBoards(projectId) {
  return (await projects.buildProjectBoards(await projects.getProject(projectId))).boards;
}

async function builtBoard(projectId, boardId) {
  return (await builtBoards(projectId)).find((entry) => entry.id === boardId);
}

function capturingGenerate(calls, onCall = async () => {}) {
  return async (request) => {
    const form = await request.formData();
    calls.push(JSON.parse(form.get("payload")));
    await onCall();
    return Response.json({ ok: true, imageBase64: TINY_PNG_BASE64, mimeType: "image/png" });
  };
}

// The review board's stage-accurate staleness check, restated.
function isCurrent(board, render) {
  const sparse = {
    renderOptions: {
      ...(board.state.quality ? { quality: board.state.quality } : {}),
      ...(board.state.background ? { background: board.state.background } : {}),
    },
  };
  return (
    render.selectionHash === board.selectionHash &&
    render.renderOptionsHash === renderOptionsHash(resolveRenderOptions(sparse, render.kind))
  );
}

function stateWrites(from) {
  return statements.slice(from).filter((sql) => /(INSERT|UPDATE)[^;]*autoboard_board_state/i.test(sql));
}

test("a draft asked for at medium saves medium to the board first, and the render is current", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  let savedDuringCall;
  const outcome = await projects.renderProjectBoard(
    projectId,
    boardId,
    { kind: "draft", quality: "medium" },
    {
      origin: "http://localhost",
      generate: capturingGenerate(calls, async () => {
        savedDuringCall = (await boardState.listBoardState(projectId)).get(boardId)?.quality;
      }),
    },
  );
  assert.equal(savedDuringCall, "medium", "saved before the paid call");
  assert.equal(calls[0].quality, "medium");
  const board = await builtBoard(projectId, boardId);
  assert.equal(board.state.quality, "medium");
  assert.equal(isCurrent(board, outcome.render), true);
  // A draft is also what the card's own hash describes.
  assert.equal(outcome.render.renderOptionsHash, board.renderOptionsHash);
});

test("asking for the quality the board already renders at writes nothing", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  const from = statements.length;
  const outcome = await projects.renderProjectBoard(
    projectId,
    boardId,
    { kind: "draft", quality: "low" },
    { origin: "http://localhost", generate: capturingGenerate(calls) },
  );
  assert.deepEqual(stateWrites(from), []);
  assert.equal(calls[0].quality, "low");
  assert.equal(isCurrent(await builtBoard(projectId, boardId), outcome.render), true);
});

test("asking a draft for its stage default when another quality is saved clears the saved one", async () => {
  const { projectId, boardId } = await projectWithBoard();
  await boardState.saveBoardState(projectId, boardId, { quality: "high" });
  const calls = [];
  const outcome = await projects.renderProjectBoard(
    projectId,
    boardId,
    { kind: "draft", quality: "low" },
    { origin: "http://localhost", generate: capturingGenerate(calls) },
  );
  const board = await builtBoard(projectId, boardId);
  assert.equal(board.state.quality, null, "saved as null so confirm and final keep their own defaults");
  assert.equal(calls[0].quality, "low");
  assert.equal(isCurrent(board, outcome.render), true);
});

test("a final is rendered at high even when asked for low, and nothing is saved", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  const deps = { origin: "http://localhost", generate: capturingGenerate(calls) };
  await projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps);
  const from = statements.length;
  const final = await projects.renderProjectBoard(projectId, boardId, { kind: "final", quality: "low" }, deps);
  assert.deepEqual(stateWrites(from), []);
  assert.equal(calls[1].quality, "high");
  assert.equal(calls[1].renderKind, "final");
  assert.equal(final.render.quality, "high");
  const board = await builtBoard(projectId, boardId);
  assert.equal(board.state.quality, null);
  assert.equal(isCurrent(board, final.render), true);
});

test("a final asked for xhigh saves xhigh and renders at it", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  const deps = { origin: "http://localhost", generate: capturingGenerate(calls) };
  await projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps);
  const final = await projects.renderProjectBoard(projectId, boardId, { kind: "final", quality: "xhigh" }, deps);
  assert.equal(calls[1].quality, "xhigh");
  const board = await builtBoard(projectId, boardId);
  assert.equal(board.state.quality, "xhigh");
  assert.equal(isCurrent(board, final.render), true);
});

test("a confirm with nothing saved renders at its own default, medium", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  const deps = { origin: "http://localhost", generate: capturingGenerate(calls) };
  await projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps);
  const confirm = await projects.renderProjectBoard(projectId, boardId, { kind: "confirm" }, deps);
  assert.equal(calls[1].quality, "medium");
  assert.equal(isCurrent(await builtBoard(projectId, boardId), confirm.render), true);
});

test("a quality that is not one of the options is refused before anything is saved or sent", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  const from = statements.length;
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft", quality: "ultra" }, {
      origin: "http://localhost",
      generate: capturingGenerate(calls),
    }),
    /quality must be one of/,
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(stateWrites(from), []);
});

test("a quality that cannot be saved stops the render before it is paid for", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  failStateSave = true;
  try {
    await assert.rejects(
      projects.renderProjectBoard(projectId, boardId, { kind: "draft", quality: "high" }, {
        origin: "http://localhost",
        generate: capturingGenerate(calls),
      }),
      /state save refused/,
    );
  } finally {
    failStateSave = false;
  }
  assert.equal(calls.length, 0);
  const { results } = await DB.prepare("SELECT id FROM autoboard_renders WHERE project_id = ?").bind(projectId).all();
  assert.deepEqual(results, []);
  assert.equal((await builtBoard(projectId, boardId)).state.quality, null);
});

test("no payload this path builds carries input_fidelity or a model", async () => {
  const { projectId, boardId } = await projectWithBoard();
  const calls = [];
  const deps = { origin: "http://localhost", generate: capturingGenerate(calls) };
  await projects.renderProjectBoard(projectId, boardId, { kind: "draft", quality: "medium" }, deps);
  await projects.renderProjectBoard(projectId, boardId, { kind: "confirm" }, deps);
  await projects.renderProjectBoard(projectId, boardId, { kind: "final" }, deps);
  for (const payload of calls) {
    assert.equal(JSON.stringify(payload).includes("input_fidelity"), false);
    assert.equal("model" in payload, false);
  }
});

test("an unknown board or project renders nothing", async () => {
  const { projectId } = await projectWithBoard();
  const calls = [];
  const deps = { origin: "http://localhost", generate: capturingGenerate(calls) };
  assert.deepEqual(await projects.renderProjectBoard(projectId, "no-such-board", {}, deps), { ok: false, missing: "board" });
  assert.deepEqual(await projects.renderProjectBoard("no-such-project", "b", {}, deps), { ok: false, missing: "project" });
  assert.equal(calls.length, 0);
});
