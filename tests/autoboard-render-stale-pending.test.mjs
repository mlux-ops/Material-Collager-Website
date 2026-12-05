// A render whose Worker died mid-render leaves its row `pending` for ever
// (autoboard-renders.ts). Past PENDING_RENDER_STALE_MS such a row is
// PRESENTED as `failed`, with no image, while the D1 row itself stays
// `pending`, so a paid image that lands late still becomes a candidate. The
// DELETE route refuses a `pending` row younger than the cutoff and deletes one
// past it. Pinned here: the cutoff and its boundary, the listing (including a
// stale row that is not first in it), the late landing, and the route.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const DB = createFakeD1();
const OUTPUTS = createFakeR2();
installWorkerEnv({ DB, OUTPUTS });

const renders = await import("../app/lib/autoboard-renders.ts");
const { IMAGE_EDIT_TIMEOUT_MS } = await import("../app/lib/image-edit.ts");
const renderRoute = await import("../app/api/autoboard/renders/[renderId]/route.ts");
const { GET: listRoute } = await import("../app/api/autoboard/projects/[id]/renders/route.ts");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";

const CUTOFF = renders.PENDING_RENDER_STALE_MS;
// A fixed clock for the tests that pass one; the route tests use Date.now().
const NOW = 1_800_000_000_000;

function keyFor(projectId, boardId, id) {
  return `autoboard/renders/${projectId}/${boardId}/${id}.png`;
}

// rows: [id, status, createdAt, boardId?]. Every row gets bytes at its key, so
// a test can show what a delete leaves behind in R2.
async function seed(projectId, rows) {
  const storage = await renders.ensureRenderStorage();
  for (const [id, status, createdAt, boardId = "b"] of rows) {
    const key = keyFor(projectId, boardId, id);
    await storage.prepare(`INSERT INTO autoboard_renders
      (id, project_id, board_id, kind, variant, status, r2_key, selection_hash, render_options_hash, quality, background, cost_usd, created_at)
      VALUES (?, ?, ?, 'draft', 'A', ?, ?, 'h', 'o', 'low', 'opaque', NULL, ?)`)
      .bind(id, projectId, boardId, status, key, createdAt)
      .run();
    await OUTPUTS.put(key, new TextEncoder().encode(`bytes of ${id}`), { httpMetadata: { contentType: "image/png" } });
  }
}

async function storedStatus(id) {
  const row = await DB.prepare("SELECT status FROM autoboard_renders WHERE id = ?").bind(id).first();
  return row?.status ?? null;
}

function listed(renderList) {
  return Object.fromEntries(renderList.map((render) => [render.id, [render.status, render.hasImage]]));
}

function deleteRequest(renderId) {
  return renderRoute.DELETE(
    new Request(`http://localhost/api/autoboard/renders/${encodeURIComponent(renderId)}`, { method: "DELETE" }),
    { params: Promise.resolve({ renderId }) },
  );
}

function board() {
  return {
    id: "b", unitType: "Penthouse", roomLabel: "Bath 2", collageType: "bathroom_fixture_collage",
    kindLabel: "Fixture Collage", title: "Bath",
    items: [{ slotId: "vanity_faucet", role: "vanity faucet", required: true, rowId: "1", sku: "A", brand: "Brizo", name: "Odin Faucet", notes: "", images: [] }],
  };
}

test("the cutoff is three one-attempt ceilings, 15 minutes", () => {
  assert.equal(CUTOFF, 3 * IMAGE_EDIT_TIMEOUT_MS);
  assert.ok(CUTOFF > IMAGE_EDIT_TIMEOUT_MS, "a live render's single attempt must fit inside the cutoff");
  // CLAUDE.md and docs/autoboard-shared-core.md state 15 minutes; a change to
  // either constant has to update them.
  assert.equal(CUTOFF, 15 * 60_000);
});

test("a pending row past the cutoff lists as failed with no image, while D1 still says pending", async () => {
  await seed("p-stale", [["s-stale", "pending", NOW - CUTOFF - 1]]);
  assert.deepEqual(listed(await renders.listRenders("p-stale", NOW)), { "s-stale": ["failed", false] });
  assert.equal(await storedStatus("s-stale"), "pending", "the derived status is never written");
});

test("a younger pending row, and one exactly at the cutoff, still list as pending", async () => {
  await seed("p-young", [
    ["y-fresh", "pending", NOW - 1_000],
    ["y-edge", "pending", NOW - CUTOFF],
    ["y-past", "pending", NOW - CUTOFF - 1],
  ]);
  assert.deepEqual(listed(await renders.listRenders("p-young", NOW)), {
    "y-fresh": ["pending", false],
    "y-edge": ["pending", false],
    "y-past": ["failed", false],
  });
});

test("candidate, picked, approved and failed rows of any age are unchanged", async () => {
  await seed("p-settled", [
    ["c-old", "candidate", 1],
    ["c-new", "candidate", NOW - 1_000],
    ["k-old", "picked", 2],
    ["a-old", "approved", 3],
    ["f-old", "failed", 4],
    ["f-new", "failed", NOW - 1_000],
  ]);
  assert.deepEqual(listed(await renders.listRenders("p-settled", NOW)), {
    "a-old": ["approved", true],
    "c-new": ["candidate", true],
    "c-old": ["candidate", true],
    "f-new": ["failed", false],
    "f-old": ["failed", false],
    "k-old": ["picked", true],
  });
});

test("a stale row that is not first in the listing is still derived", async () => {
  // ORDER BY board_id, created_at DESC: the newer candidate comes first, so
  // the stale rows sit at index 1 and 2. A listing that handed each row's
  // array index in as the clock would show them as pending.
  await seed("p-order", [
    ["o-new", "candidate", NOW - 1_000],
    ["o-stale-1", "pending", NOW - CUTOFF - 5_000],
    ["o-stale-2", "pending", NOW - CUTOFF - 9_000],
  ]);
  const renderList = await renders.listRenders("p-order", NOW);
  assert.deepEqual(renderList.map((render) => render.id), ["o-new", "o-stale-1", "o-stale-2"]);
  assert.deepEqual(renderList.map((render) => [render.status, render.hasImage]), [
    ["candidate", true],
    ["failed", false],
    ["failed", false],
  ]);
});

test("the project's render list route judges age against the real clock", async () => {
  await seed("p-route-list", [
    ["r-live", "pending", Date.now() - 60_000],
    ["r-dead", "pending", Date.now() - CUTOFF - 60_000],
  ]);
  const response = await listRoute(new Request("http://localhost/api/autoboard/projects/p-route-list/renders"), {
    params: Promise.resolve({ id: "p-route-list" }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.deepEqual(listed(body.renders), { "r-dead": ["failed", false], "r-live": ["pending", false] });
});

test("a render that lands after its row passed the cutoff still becomes a candidate and keeps its image", async () => {
  let listedMidCall;
  let renderId;
  const render = await renders.renderBoardDraft("p-late", board(), "", {
    origin: "http://localhost",
    generate: async () => {
      // The image API took longer than the cutoff: back-date the pending row
      // the way the passing of that time would have.
      const row = await DB.prepare("SELECT id FROM autoboard_renders WHERE project_id = 'p-late'").first();
      renderId = row.id;
      await DB.prepare("UPDATE autoboard_renders SET created_at = ? WHERE id = ?")
        .bind(Date.now() - CUTOFF - 60_000, renderId)
        .run();
      listedMidCall = listed(await renders.listRenders("p-late"));
      return Response.json({ ok: true, imageBase64: TINY_PNG_BASE64, mimeType: "image/png", costUsd: 0.02 });
    },
  });
  assert.deepEqual(listedMidCall, { [renderId]: ["failed", false] }, "while it was late, it read as failed");
  assert.equal(render.id, renderId);
  assert.equal(render.status, "candidate");
  assert.equal(render.hasImage, true);
  assert.equal(await storedStatus(renderId), "candidate");
  assert.equal(OUTPUTS.objects.has(keyFor("p-late", "b", renderId)), true, "the paid image is kept");
  assert.deepEqual(listed(await renders.listRenders("p-late")), { [renderId]: ["candidate", true] });
});

test("deleteSettledRender refuses a pending row up to the cutoff and deletes one past it", async () => {
  await seed("p-edge-delete", [["e-edge", "pending", NOW - CUTOFF]]);
  // The same clock the listing uses: presented as pending, so refused.
  assert.deepEqual(listed(await renders.listRenders("p-edge-delete", NOW)), { "e-edge": ["pending", false] });
  assert.equal(await renders.deleteSettledRender("e-edge", NOW), "in_flight");
  assert.equal(await storedStatus("e-edge"), "pending");
  assert.equal(OUTPUTS.objects.has(keyFor("p-edge-delete", "b", "e-edge")), true);
  // One millisecond later it is presented as failed, so it is deleted.
  assert.deepEqual(listed(await renders.listRenders("p-edge-delete", NOW + 1)), { "e-edge": ["failed", false] });
  assert.equal(await renders.deleteSettledRender("e-edge", NOW + 1), "deleted");
  assert.equal(await storedStatus("e-edge"), null);
  assert.equal(OUTPUTS.objects.has(keyFor("p-edge-delete", "b", "e-edge")), false);
  assert.equal(await renders.deleteSettledRender("no-such-render", NOW), "missing");
});

test("DELETE route: a young pending render is refused with 409 and nothing is deleted", async () => {
  await seed("p-route-young", [["d-young", "pending", Date.now() - 60_000]]);
  const response = await deleteRequest("d-young");
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(
    body.error,
    "This render is still in progress. It can be deleted once it finishes, or 15 minutes after it started if it never does.",
  );
  assert.equal(await storedStatus("d-young"), "pending");
  assert.equal(OUTPUTS.objects.has(keyFor("p-route-young", "b", "d-young")), true);
});

test("DELETE route: a stale pending render and a failed one are deleted, row and R2 object", async () => {
  await seed("p-route-settled", [
    ["d-stale", "pending", Date.now() - CUTOFF - 60_000],
    ["d-failed", "failed", Date.now() - 60_000],
  ]);
  for (const id of ["d-stale", "d-failed"]) {
    const response = await deleteRequest(id);
    assert.equal(response.status, 200, id);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(await storedStatus(id), null, id);
    assert.equal(OUTPUTS.objects.has(keyFor("p-route-settled", "b", id)), false, id);
  }
});

test("DELETE route: an unknown render still answers 404 No such render", async () => {
  const response = await deleteRequest("render-does-not-exist");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: "No such render." });
});
