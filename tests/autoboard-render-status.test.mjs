// What the `pending` and `failed` render statuses may and may not do.
//
// Neither has an image: a pending render's R2 key is reserved, not filled, and
// a failed one never got one. So neither can be picked, approved or put back
// as a candidate; neither is released when another render is picked; neither
// is served as an image; and neither can be the layout source a confirm or
// final locks to. Both are still listed, so a paid failure stays visible, and
// both can be deleted.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const DB = createFakeD1();
const OUTPUTS = createFakeR2();
installWorkerEnv({ DB, OUTPUTS });
const renders = await import("../app/lib/autoboard-renders.ts");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";

let clock = 1_000;

// rows: [id, status, kind?, contentType?]. Every row gets its key's object in
// R2 so a test can show a no-image status is refused even when bytes exist.
async function seed(projectId, rows) {
  const storage = await renders.ensureRenderStorage();
  for (const [id, status, kind = "draft", contentType = "image/png"] of rows) {
    const key = `autoboard/renders/${projectId}/b/${id}.png`;
    clock += 1;
    await storage.prepare(`INSERT INTO autoboard_renders
      (id, project_id, board_id, kind, variant, status, r2_key, selection_hash, render_options_hash, quality, background, cost_usd, created_at)
      VALUES (?, ?, 'b', ?, 'B', ?, ?, 'h', 'o', 'low', 'opaque', NULL, ?)`)
      .bind(id, projectId, kind, status, key, clock)
      .run();
    await OUTPUTS.put(key, new TextEncoder().encode(`bytes of ${id}`), { httpMetadata: { contentType } });
  }
}

async function statuses(projectId) {
  const { results } = await DB.prepare("SELECT id, status FROM autoboard_renders WHERE project_id = ? ORDER BY id")
    .bind(projectId)
    .all();
  return Object.fromEntries(results.map((row) => [row.id, row.status]));
}

function board() {
  return {
    id: "b", unitType: "Penthouse", roomLabel: "Bath 2", collageType: "bathroom_fixture_collage",
    kindLabel: "Fixture Collage", title: "Bath",
    items: [{ slotId: "vanity_faucet", role: "vanity faucet", required: true, rowId: "1", sku: "A", brand: "Brizo", name: "Odin Faucet", notes: "", images: [] }],
  };
}

function capturingGenerate(calls) {
  return async (request) => {
    const form = await request.formData();
    calls.push({ payload: JSON.parse(form.get("payload")), files: form.getAll("image[]") });
    return Response.json({ ok: true, imageBase64: TINY_PNG_BASE64, mimeType: "image/png" });
  };
}

test("a pending or failed render cannot be moved to any status", async () => {
  await seed("p-refuse", [["r-pending", "pending"], ["r-failed", "failed"]]);
  for (const status of ["candidate", "picked", "approved"]) {
    await assert.rejects(renders.setRenderStatus("r-pending", status), /still in progress and has no image/);
    await assert.rejects(renders.setRenderStatus("r-failed", status), /failed and has no image/);
  }
  assert.deepEqual(await statuses("p-refuse"), { "r-failed": "failed", "r-pending": "pending" });
});

test("picking a render releases only picked and approved ones; pending and failed keep their status", async () => {
  await seed("p-release", [
    ["r-old", "picked"],
    ["r-appr", "approved"],
    ["r-pend", "pending"],
    ["r-fail", "failed"],
    ["r-new", "candidate"],
  ]);
  const picked = await renders.setRenderStatus("r-new", "picked");
  assert.equal(picked.status, "picked");
  assert.equal(picked.hasImage, true);
  assert.deepEqual(await statuses("p-release"), {
    "r-appr": "candidate",
    "r-fail": "failed",
    "r-new": "picked",
    "r-old": "candidate",
    "r-pend": "pending",
  });
});

test("only a render with an image is served, even when bytes sit at a no-image row's key", async () => {
  await seed("p-serve", [["s-pend", "pending"], ["s-fail", "failed"], ["s-cand", "candidate"]]);
  assert.equal(await renders.getRenderObject("s-pend"), null);
  assert.equal(await renders.getRenderObject("s-fail"), null);
  const served = await renders.getRenderObject("s-cand");
  assert.equal(await served.text(), "bytes of s-cand");
  assert.equal(await renders.getRenderObject("no-such-render"), null);
});

test("every render is listed, each saying whether it has an image", async () => {
  await seed("p-list", [["l-pend", "pending"], ["l-fail", "failed"], ["l-cand", "candidate"], ["l-pick", "picked"]]);
  const listed = await renders.listRenders("p-list", clock);
  assert.deepEqual(
    Object.fromEntries(listed.map((render) => [render.id, [render.status, render.hasImage]])),
    {
      "l-cand": ["candidate", true],
      "l-fail": ["failed", false],
      "l-pend": ["pending", false],
      "l-pick": ["picked", true],
    },
  );
});

test("a confirm never locks to a failed or pending draft, even when it is the only one", async () => {
  await seed("p-nosource", [["n-fail", "failed"]]);
  const calls = [];
  const options = { kind: "confirm", generate: capturingGenerate(calls), origin: "http://localhost" };
  await assert.rejects(renders.renderBoardDraft("p-nosource", board(), "", options), /Pick a Draft variant first/);
  await assert.rejects(
    renders.renderBoardDraft("p-nosource", board(), "", { ...options, sourceRenderId: "n-fail" }),
    /not in this board, or has no image/,
  );
  await seed("p-nosource", [["n-pend", "pending"]]);
  await assert.rejects(
    renders.renderBoardDraft("p-nosource", board(), "", { ...options, sourceRenderId: "n-pend" }),
    /not in this board, or has no image/,
  );
  await assert.rejects(
    renders.renderBoardDraft("p-nosource", board(), "", { ...options, kind: "final" }),
    /Pick a Confirm or Draft render first/,
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(await statuses("p-nosource"), { "n-fail": "failed", "n-pend": "pending" });
});

test("a confirm takes the board's only image-holding draft, its bytes and type, as Image 1", async () => {
  // A newer failed draft does not count: the one candidate is the only render
  // with an image, so it is the source.
  await seed("p-source", [["d-ok", "candidate", "draft", "image/webp"], ["d-fail", "failed"]]);
  const calls = [];
  const render = await renders.renderBoardDraft("p-source", board(), "", {
    kind: "confirm",
    generate: capturingGenerate(calls),
    origin: "http://localhost",
  });
  assert.equal(calls.length, 1);
  const [layout] = calls[0].files;
  assert.equal(layout.name, "approved-draft.png");
  assert.equal(layout.type, "image/webp");
  assert.equal(await layout.text(), "bytes of d-ok");
  // The confirm takes its variant from the source render.
  assert.equal(render.variant, "B");
  assert.equal(render.kind, "confirm");
});

test("confirm and final payloads match the CLI's (scripts/autoboard/lib/render.mjs)", async () => {
  await seed("p-payload", [["c-draft", "picked"]]);
  const calls = [];
  const common = { generate: capturingGenerate(calls), origin: "http://localhost" };
  const confirm = await renders.renderBoardDraft("p-payload", board(), "", { ...common, kind: "confirm" });
  await renders.renderBoardDraft("p-payload", board(), "", { ...common, kind: "final", sourceRenderId: confirm.id });
  const [confirmPayload, finalPayload] = calls.map((call) => call.payload);
  assert.equal(confirmPayload.layoutReference, true);
  assert.equal(confirmPayload.renderKind, "studio");
  assert.equal(confirmPayload.outputResolution, "standard");
  assert.equal(confirmPayload.quality, "medium");
  assert.equal(finalPayload.layoutReference, true);
  assert.equal(finalPayload.renderKind, "final");
  assert.equal(finalPayload.outputResolution, "final");
  assert.equal(finalPayload.quality, "high");
  for (const payload of [confirmPayload, finalPayload]) {
    assert.equal("input_fidelity" in payload, false);
    assert.equal("model" in payload, false, "the generate route picks the model, never the payload");
  }
  // The final's Image 1 is the confirm it was pointed at.
  assert.equal(await calls[1].files[0].text(), new TextDecoder().decode(Uint8Array.from(atob(TINY_PNG_BASE64), (c) => c.charCodeAt(0))));
});

test("a failed or pending render can be deleted, singly or with its project", async () => {
  await seed("p-delete", [["x-fail", "failed"], ["x-pend", "pending"], ["x-cand", "candidate"]]);
  assert.equal(await renders.deleteRender("x-fail"), true);
  assert.deepEqual(await statuses("p-delete"), { "x-cand": "candidate", "x-pend": "pending" });
  await renders.deleteProjectRenders("p-delete");
  assert.deepEqual(await statuses("p-delete"), {});
  assert.equal([...OUTPUTS.objects.keys()].some((key) => key.includes("/p-delete/")), false);
});
