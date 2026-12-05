// A board render is recorded BEFORE it is paid for (autoboard-renders.ts).
//
// The row goes in as `pending` with its id and R2 key fixed, then the image
// API is called. Each way a render can end is pinned here: it lands as a
// candidate; it never started (insert refused, so generate is never called);
// it failed where the generate route proves nothing was sent (row removed);
// it failed where the request may have reached the image API (row kept as
// `failed`, because it may have been billed); the bookkeeping itself fails
// (the render's own error wins and the row stays `pending`); and the row is
// deleted while the render is in flight (the image is not kept).
//
// The last group runs the REAL /api/generate handler with only the network
// stubbed, so "never reached the image API" is judged on what the route
// actually answers, not on a hand-written stand-in.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";

let failRenderInsert = false;
let failSettle = false;
const DB = createFakeD1({
  beforeStatement: async (kind, sql) => {
    if (failRenderInsert && /INSERT INTO autoboard_renders/i.test(sql)) throw new Error("insert refused");
    if (failSettle && /(DELETE FROM|UPDATE) autoboard_renders[\s\S]*status = 'pending'/i.test(sql) && !/'candidate'/.test(sql)) {
      throw new Error("settle refused");
    }
  },
});
const OUTPUTS = createFakeR2();
installWorkerEnv({ DB, OUTPUTS });

const projects = await import("../app/lib/autoboard-projects.ts");
const photos = await import("../app/lib/autoboard-photos.ts");
const renders = await import("../app/lib/autoboard-renders.ts");
const { POST: realGenerate } = await import("../app/api/generate/route.ts");

let fixtureCount = 0;

// A blank project with two photographed fixtures in one bath: a built board
// needs at least two filled slots.
async function projectWithPhoto() {
  fixtureCount += 1;
  const project = await projects.createBlankProject({ name: `Lifecycle ${fixtureCount}` });
  let rowId = "";
  for (const itemName of ["Odin Faucet", "Rain Shower Head"]) {
    const added = await projects.addProjectRow(project.id, {
      itemName,
      unitType: "Penthouse",
      roomType: "Primary Bath",
      costCode: "11 45",
      sku: `SKU-${itemName.length}`,
    });
    rowId ||= added.added.rowId;
    const photo = await photos.ingestUploadedPhoto(project.id, added.added.rowId, {
      mimeType: "image/png",
      dataBase64: TINY_PNG_BASE64,
    });
    await photos.setPhotoStatus(photo.id, "selected");
  }
  const { boards } = await projects.buildProjectBoards(await projects.getProject(project.id));
  const board = boards.find((entry) => entry.items.some((item) => item.rowId === rowId));
  assert.ok(board, "the faucet lands on a board");
  return { projectId: project.id, boardId: board.id };
}

async function renderRows(projectId) {
  const { results } = await DB.prepare(
    "SELECT id, status, r2_key, cost_usd FROM autoboard_renders WHERE project_id = ? ORDER BY created_at",
  ).bind(projectId).all();
  return results;
}

function okGenerate(onCall = () => {}) {
  return async (request) => {
    await onCall(request);
    return Response.json({ ok: true, imageBase64: TINY_PNG_BASE64, mimeType: "image/png", costUsd: 0.02 });
  };
}

function deps(generate) {
  return { generate, origin: "http://localhost" };
}

test("the render is recorded as pending, with its R2 key fixed, before generate is called", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  let seenDuringCall;
  let storedDuringCall;
  const outcome = await projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(okGenerate(async () => {
    seenDuringCall = await renderRows(projectId);
    storedDuringCall = seenDuringCall.length ? OUTPUTS.objects.has(seenDuringCall[0].r2_key) : null;
  })));

  assert.equal(seenDuringCall.length, 1);
  assert.equal(seenDuringCall[0].status, "pending");
  assert.match(seenDuringCall[0].id, /^render-[0-9a-f-]{36}$/);
  assert.equal(seenDuringCall[0].r2_key, `autoboard/renders/${projectId}/${boardId}/${seenDuringCall[0].id}.png`);
  assert.equal(storedDuringCall, false, "nothing is stored before the image exists");

  assert.equal(outcome.ok, true);
  assert.equal(outcome.render.id, seenDuringCall[0].id, "the id issued before the call is the render's id");
  assert.equal(outcome.render.status, "candidate");
  assert.equal(outcome.render.hasImage, true);
  const after = await renderRows(projectId);
  assert.deepEqual(after.map((row) => [row.id, row.status, row.cost_usd]), [[outcome.render.id, "candidate", 0.02]]);
  assert.equal(OUTPUTS.objects.has(after[0].r2_key), true);
});

test("a render whose record cannot be written is never sent", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  let calls = 0;
  failRenderInsert = true;
  try {
    await assert.rejects(
      projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(okGenerate(() => { calls += 1; }))),
      /insert refused/,
    );
  } finally {
    failRenderInsert = false;
  }
  assert.equal(calls, 0);
  assert.deepEqual(await renderRows(projectId), []);
});

test("generate throwing leaves the render recorded as failed: it may have reached the image API", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(async () => {
      throw new TypeError("network down");
    })),
    /network down/,
  );
  const rows = await renderRows(projectId);
  assert.deepEqual(rows.map((row) => row.status), ["failed"]);
  assert.equal(OUTPUTS.objects.has(rows[0].r2_key), false);
  const listed = await renders.listRenders(projectId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hasImage, false);
});

test("a 400 or 401 that carries no diagnostics, or no attempt, removes the record: nothing was sent", async () => {
  for (const [status, body] of [
    [400, { ok: false, error: "Missing generation payload." }],
    [401, { ok: false, error: "Add an OpenAI API key in Settings before generating." }],
    [400, { ok: false, error: "One or more reference images were missing.", diagnostics: { attempts: [] } }],
  ]) {
    const { projectId, boardId } = await projectWithPhoto();
    await assert.rejects(
      projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(async () => Response.json(body, { status }))),
      (error) => error.message === `The render failed: ${body.error}`,
    );
    assert.deepEqual(await renderRows(projectId), [], `status ${status} with ${JSON.stringify(body.diagnostics)}`);
  }
});

test("a failure after an attempt, any other status, or an unreadable body keeps the record as failed", async () => {
  const cases = [
    // "OpenAI did not return image data" is a 400 AFTER a succeeded attempt.
    [400, JSON.stringify({ ok: false, error: "OpenAI did not return image data.", diagnostics: { attempts: [{ outcome: "succeeded" }] } })],
    [500, JSON.stringify({ ok: false, error: "upstream exploded" })],
    [429, JSON.stringify({ ok: false, error: "rate limited", diagnostics: { attempts: [{ outcome: "failed" }] } })],
    [400, "<html>not json</html>"],
    [401, JSON.stringify({ ok: false, error: "odd", diagnostics: "not an object" })],
  ];
  for (const [status, body] of cases) {
    const { projectId, boardId } = await projectWithPhoto();
    await assert.rejects(
      projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(async () => new Response(body, { status }))),
      /The render failed/,
    );
    assert.deepEqual((await renderRows(projectId)).map((row) => row.status), ["failed"], `${status} ${body}`);
  }
});

test("a success response with no usable image is failed and stores nothing", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(async () => Response.json({ ok: true }))),
    /came back empty/,
  );
  const rows = await renderRows(projectId);
  assert.deepEqual(rows.map((row) => row.status), ["failed"]);
  assert.equal(OUTPUTS.objects.has(rows[0].r2_key), false);
});

test("bookkeeping that fails after a failed render keeps the render's own error and leaves the row pending", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  failSettle = true;
  try {
    await assert.rejects(
      projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(async () => {
        throw new Error("the image API timed out");
      })),
      /the image API timed out/,
    );
  } finally {
    failSettle = false;
  }
  assert.deepEqual((await renderRows(projectId)).map((row) => row.status), ["pending"]);
});

test("a render whose record was deleted while it was in flight is not kept", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  let reservedKey;
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(okGenerate(async () => {
      const [pending] = await renderRows(projectId);
      reservedKey = pending.r2_key;
      assert.equal(await renders.deleteRender(pending.id), true);
    }))),
    /finished after it was deleted/,
  );
  assert.deepEqual(await renderRows(projectId), []);
  assert.equal(OUTPUTS.objects.has(reservedKey), false, "the image written for the deleted record is removed");
});

test("a request abandoned before it starts writes no record and calls nothing", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, {
      ...deps(okGenerate(() => { calls += 1; })),
      signal: controller.signal,
    }),
    { name: "AbortError" },
  );
  assert.equal(calls, 0);
  assert.deepEqual(await renderRows(projectId), []);
});

// --- the real /api/generate handler, network stubbed ------------------------

function withKey(t, value) {
  const previous = process.env.OPENAI_API_KEY;
  if (value === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = value;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
}

test("real route: no OpenAI key removes the record and sends nothing", async (t) => {
  withKey(t, undefined);
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("no request should leave");
  });
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(realGenerate)),
    /The render failed: .*API key/,
  );
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await renderRows(projectId), []);
});

test("real route: a missing reference file removes the record and sends nothing", async (t) => {
  withKey(t, "test-only");
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("no request should leave");
  });
  const { projectId, boardId } = await projectWithPhoto();
  // The same payload with its files dropped on the way in.
  const withoutFiles = async (request) => {
    const form = await request.formData();
    const stripped = new FormData();
    stripped.set("payload", form.get("payload"));
    return realGenerate(new Request(request.url, { method: "POST", body: stripped }));
  };
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(withoutFiles)),
    /reference images were missing/,
  );
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await renderRows(projectId), []);
});

test("real route: an upstream 500 keeps the record as failed", async (t) => {
  withKey(t, "test-only");
  const network = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "server error", type: "server_error" } }, { status: 500 }));
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(realGenerate)), /The render failed/);
  assert.equal(network.mock.callCount(), 1, "one upstream attempt, no retry");
  assert.deepEqual((await renderRows(projectId)).map((row) => row.status), ["failed"]);
});

test("real route: a network error on the image request keeps the record as failed", async (t) => {
  withKey(t, "test-only");
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(realGenerate)), /The render failed/);
  assert.deepEqual((await renderRows(projectId)).map((row) => row.status), ["failed"]);
});

test("real route: an answer with no image data keeps the record as failed", async (t) => {
  withKey(t, "test-only");
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [], usage: { total_tokens: 1 } }));
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(realGenerate)),
    /did not return image data/,
  );
  assert.deepEqual((await renderRows(projectId)).map((row) => row.status), ["failed"]);
});

test("real route: a request abandoned while the image call is in flight keeps the record as failed", async (t) => {
  withKey(t, "test-only");
  const controller = new AbortController();
  // The upstream call is under way when the reviewer leaves: it only ends
  // when its signal fires. By then the image API may have accepted it.
  const network = t.mock.method(globalThis, "fetch", (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    setImmediate(() => controller.abort());
  }));
  const { projectId, boardId } = await projectWithPhoto();
  await assert.rejects(
    projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, { ...deps(realGenerate), signal: controller.signal }),
    /The render failed/,
  );
  assert.equal(network.mock.callCount(), 1);
  const rows = await renderRows(projectId);
  assert.deepEqual(rows.map((row) => row.status), ["failed"], "an attempt was recorded, so it is not treated as never sent");
  assert.equal(OUTPUTS.objects.has(rows[0].r2_key), false);
});

test("a request abandoned after the image came back still keeps the paid image", async () => {
  const { projectId, boardId } = await projectWithPhoto();
  const controller = new AbortController();
  const outcome = await projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, {
    ...deps(okGenerate(() => controller.abort())),
    signal: controller.signal,
  });
  assert.equal(outcome.render.status, "candidate");
  const rows = await renderRows(projectId);
  assert.deepEqual(rows.map((row) => row.status), ["candidate"]);
  assert.equal(OUTPUTS.objects.has(rows[0].r2_key), true);
});

test("real route: a draft lands as a candidate on gpt-image-2.6-sunburst with no input_fidelity", async (t) => {
  withKey(t, "test-only");
  let submitted;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    submitted = init.body;
    return Response.json({ data: [{ b64_json: TINY_PNG_BASE64 }], usage: { total_tokens: 5 } });
  });
  const { projectId, boardId } = await projectWithPhoto();
  const outcome = await projects.renderProjectBoard(projectId, boardId, { kind: "draft" }, deps(realGenerate));
  assert.equal(outcome.render.status, "candidate");
  assert.equal(submitted.get("model"), "gpt-image-2.6-sunburst");
  assert.equal(submitted.get("quality"), "low");
  assert.equal(submitted.has("input_fidelity"), false);
  assert.deepEqual((await renderRows(projectId)).map((row) => row.status), ["candidate"]);
});
