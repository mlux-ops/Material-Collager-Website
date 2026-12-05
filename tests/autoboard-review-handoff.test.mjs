// The Review Boards -> Generator / Workbench hand-off mapping
// (app/lib/review-board-handoff.ts), tested without a browser: the pure
// builders with injected keys, clock and blob cache, the asset guard, and the
// storage names the hand-off restates from pages it cannot import.
//
// The Workbench graph is also put through the Workbench's OWN export and
// import validation, so its node kinds, params, port ids and blob keys are
// checked by the code that will read them, not by a copy of its rules.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  GENERATOR_BLOB_KEY_PREFIX,
  GENERATOR_CURRENT_DRAFT_KEY,
  GENERATOR_DRAFT_DB_NAME,
  GENERATOR_DRAFT_STORE_NAME,
  GENERATOR_DRAFT_VERSION,
  WORKBENCH_ACTIVE_GRAPH_KEY,
  buildGeneratorDraft,
  buildWorkbenchGraph,
  fetchHandoffAssets,
  handoffArtDirection,
  handoffAssetPath,
  handoffAssets,
} from "../app/lib/review-board-handoff.ts";
import { putBlob } from "../app/components/workbench/blob-cache.ts";
import { buildExportGraph, serializeExportGraph, validateImport } from "../app/components/workbench/export-import.ts";
import { defaultParams } from "../app/components/workbench/nodes/manifests.ts";
import { ITEM_PRESETS } from "../app/lib/collage.ts";

const ORIGIN = "https://collager.example";

function deps() {
  let counter = 0;
  return { createKey: (prefix) => `${prefix}-${++counter}`, now: () => 1_700_000_000_000 };
}

function input(overrides = {}) {
  return {
    boardId: "penthouse-primary-bath-fixture",
    title: "Penthouse · Primary Bath",
    collageType: "bathroom_fixture_collage",
    instruction: "Warm brass throughout.",
    heroItemId: "vanity_faucet",
    quality: "medium",
    background: "opaque",
    slots: [
      {
        slotId: "vanity_faucet", role: "vanity faucet", name: "Odin Faucet", brand: "Brizo", sku: "BR-1",
        note: "Brushed brass", photoUrls: ["/api/autoboard/photos/photo-1", "/api/autoboard/photos/photo-2"],
      },
      { slotId: "shower_head", role: "shower head", name: "Rain Head", brand: "Kohler", photoUrls: ["/api/autoboard/photos/photo-3"] },
      { slotId: "towel_bar", role: "towel bar", name: "Bar", brand: "Emtek", photoUrls: ["/api/autoboard/photos/photo-4"] },
    ],
    layoutRender: { id: "render-9", kind: "draft", variant: "B", imageUrl: "/api/autoboard/renders/render-9/image" },
    ...overrides,
  };
}

function blobsFor(handoff, type = "image/png") {
  const blobs = new Map();
  for (const { url } of handoffAssets(handoff, ORIGIN)) blobs.set(url, new Blob([`bytes of ${url}`], { type }));
  return blobs;
}

test("the storage names match the Generator page and the Workbench app", () => {
  const generator = readFileSync(new URL("../app/generator/page.tsx", import.meta.url), "utf8");
  assert.ok(generator.includes(`const DRAFT_DB_NAME = "${GENERATOR_DRAFT_DB_NAME}";`));
  assert.ok(generator.includes(`const DRAFT_STORE_NAME = "${GENERATOR_DRAFT_STORE_NAME}";`));
  assert.ok(generator.includes(`const CURRENT_DRAFT_KEY = "${GENERATOR_CURRENT_DRAFT_KEY}";`));
  assert.ok(generator.includes(`const BLOB_KEY_PREFIX = "${GENERATOR_BLOB_KEY_PREFIX}";`));
  assert.ok(generator.includes(`version: ${GENERATOR_DRAFT_VERSION},`));
  assert.ok(generator.includes('if (record?.format !== "split") return;'), "the Generator still reads split drafts");
  assert.ok(generator.includes("const fileKey = reference.uiKey;"), "a reference blob is keyed by its uiKey");
  assert.ok(generator.includes("const fileKey = `layout-${layoutMaster.uiKey}`;"), "a layout master blob is keyed layout-<uiKey>");
  const workbench = readFileSync(new URL("../app/components/workbench/WorkbenchApp.tsx", import.meta.url), "utf8");
  assert.ok(workbench.includes(`const ACTIVE_GRAPH_ID_STORAGE_KEY = "${WORKBENCH_ACTIVE_GRAPH_KEY}";`));
});

test("only this app's own stored photos and renders can be handed off", () => {
  assert.equal(handoffAssetPath("/api/autoboard/photos/photo-1", ORIGIN), "/api/autoboard/photos/photo-1");
  assert.equal(handoffAssetPath(" /api/autoboard/renders/r/image?v=2 ", ORIGIN), "/api/autoboard/renders/r/image?v=2");
  for (const url of [
    "//evil.example/a.png",
    "/\\evil.example/a.png",
    "https://evil.example/api/autoboard/photos/x",
    "https://collager.example/api/autoboard/photos/x",
    "api/autoboard/photos/x",
    "/api/autoboard/../generate",
    "/api/autoboard/%2e%2e/generate",
    "/api/generate",
    "javascript:alert(1)",
    "",
  ]) {
    assert.throws(() => handoffAssetPath(url, ORIGIN), /Only project-stored reference images/, url);
  }
});

test("every image is checked, and duplicates read once, before anything is fetched", async () => {
  const handoff = input();
  handoff.slots[1].photoUrls.push("/api/autoboard/photos/photo-1");
  assert.equal(handoffAssets(handoff, ORIGIN).length, 5);

  const bad = input();
  bad.slots[2].photoUrls = ["https://evil.example/x.png"];
  let calls = 0;
  await assert.rejects(
    fetchHandoffAssets(bad, { origin: ORIGIN, fetchImpl: async () => { calls += 1; return new Response("x"); } }),
    /Only project-stored reference images/,
  );
  assert.equal(calls, 0);
});

test("assets are read same-origin, uncached, and must be PNG, JPEG or WebP", async () => {
  const seen = [];
  const blobs = await fetchHandoffAssets(input(), {
    origin: ORIGIN,
    fetchImpl: async (path, init) => {
      seen.push([path, init.cache, init.credentials]);
      return new Response("img", { headers: { "content-type": path.includes("photo-1") ? "image/jpg" : "image/png" } });
    },
  });
  assert.equal(seen.length, 5);
  for (const [path, cache, credentials] of seen) {
    assert.ok(path.startsWith("/api/autoboard/"));
    assert.equal(cache, "no-store");
    assert.equal(credentials, "same-origin");
  }
  assert.equal(blobs.get("/api/autoboard/photos/photo-1").type, "image/jpeg");

  for (const [response, message] of [
    [new Response("gone", { status: 404 }), /Could not read reference image \(404\)/],
    [new Response("", { headers: { "content-type": "image/png" } }), /came back empty/],
    [new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }), /not a PNG, JPEG or WebP/],
  ]) {
    await assert.rejects(fetchHandoffAssets(input(), { origin: ORIGIN, fetchImpl: async () => response.clone() }), message);
  }
});

test("the art direction is the variant's: materials only, soft daylight", () => {
  assert.deepEqual(handoffArtDirection({}), {
    composition: "editorial", density: "balanced", styling: "materials_only", lighting: "soft_daylight",
  });
  assert.deepEqual(handoffArtDirection({ layoutRender: { variant: "B" } }), {
    composition: "structured", density: "airy", styling: "materials_only", lighting: "soft_daylight",
  });
  assert.equal(handoffArtDirection({ variant: "C", layoutRender: { variant: "B" } }).composition, "catalog");
  assert.equal(handoffArtDirection({ variant: "nope" }).composition, "editorial");
});

test("the Generator draft is a split record the Generator restores, with every blob it names", () => {
  const handoff = input();
  const { draft, files } = buildGeneratorDraft(handoff, blobsFor(handoff), deps());

  assert.equal(draft.version, 2);
  assert.equal(draft.format, "split");
  assert.equal(draft.collageType, "bathroom_fixture_collage");
  assert.equal(draft.orientation, "default");
  assert.equal(draft.quality, "medium");
  assert.equal(draft.background, "opaque");
  assert.equal(draft.outputResolution, "studio");
  assert.equal(draft.composition, "structured", "the layout render's variant B");
  assert.equal(draft.styling, "materials_only");
  assert.equal(draft.lighting, "soft_daylight");
  assert.equal(draft.heroItemId, "vanity_faucet");
  assert.equal(draft.outputFilename, "penthouse_primary_bath.png");
  assert.equal(draft.savedAt, 1_700_000_000_000);

  // Preset slots in preset order, then the extra slot.
  const presetIds = ITEM_PRESETS.bathroom_fixture_collage.map((item) => item.id);
  assert.deepEqual(draft.items.map((item) => item.id), [...presetIds, "towel_bar"]);
  const faucet = draft.items.find((item) => item.id === "vanity_faucet");
  assert.equal(faucet.references.length, 2);
  assert.equal(faucet.references[0].primary, true);
  assert.equal(faucet.required, true);
  assert.equal(faucet.notes, "SKU: BR-1 · Brushed brass · Board direction: Warm brass throughout.");
  const empty = draft.items.find((item) => !item.references.length);
  assert.equal(empty.required, false, "an empty preset slot does not block the Generator");

  // Every reference and the layout master point at a file in the write set.
  for (const item of draft.items) {
    for (const reference of item.references) {
      assert.equal(reference.fileKey, reference.uiKey);
      assert.ok(files.get(reference.fileKey) instanceof File);
    }
  }
  assert.equal(draft.layoutMaster.fileKey, `layout-${draft.layoutMaster.uiKey}`);
  const layout = files.get(draft.layoutMaster.fileKey);
  assert.equal(layout.name, draft.layoutMaster.name);
  assert.equal(files.size, 5);
});

test("the Generator draft falls back to the Generator's own defaults for unknown options", () => {
  const handoff = input({ quality: "ultra", background: "chartreuse", layoutRender: null, heroItemId: null, instruction: "" });
  const { draft, files } = buildGeneratorDraft(handoff, blobsFor(handoff, "image/webp"), deps());
  assert.equal(draft.quality, "high");
  assert.equal(draft.background, "opaque");
  assert.equal("layoutMaster" in draft, false);
  assert.equal(draft.heroItemId, "");
  assert.ok([...files.values()].every((file) => file.type === "image/webp" && file.name.endsWith(".webp")));
});

test("the Workbench graph wires References -> Collage Board -> Export, and leaves the board unrun", () => {
  const handoff = input();
  const cached = new Map();
  const { name, nodes, edges } = buildWorkbenchGraph(handoff, blobsFor(handoff), {
    ...deps(),
    cacheBlob: (key, blob) => {
      cached.set(key, blob);
      return `blob:test/${key}`;
    },
  });
  assert.equal(name, "Penthouse · Primary Bath");
  assert.deepEqual(nodes.map((node) => node.data.kind), ["references", "collageBoard", "exportDownload", "note"]);
  const [references, board, exporter, note] = nodes;

  const items = references.data.params.referenceItems;
  for (const item of items) for (const key of item.imageKeys) assert.ok(key.startsWith(`${references.id}:`), key);
  assert.equal(items.find((item) => item.id === "vanity_faucet").imageKeys.length, 2);
  assert.equal(references.data.runs[0].values[0][0].kind, "references");

  assert.deepEqual(board.data.params, {
    ...defaultParams("collageBoard"),
    collageType: "bathroom_fixture_collage",
    orientation: "default",
    outputResolution: "studio",
    quality: "medium",
  });
  const image = board.data.runs[0].values[0][0];
  assert.ok(image.cacheKey.startsWith(`${board.id}:`));
  assert.equal(image.url, `blob:test/${image.cacheKey}`);
  assert.equal(image.mimeType, "image/png");
  assert.equal(image.provenance, "review-board:draft-B");
  assert.equal(exporter.data.params.exportFormat, "png");
  assert.match(note.data.params.text, /Warm brass throughout\./);

  assert.deepEqual(
    edges.map((edge) => [edge.source, edge.sourceHandle, edge.target, edge.targetHandle]),
    [[references.id, "references", board.id, "items"], [board.id, "image", exporter.id, "image"]],
  );
  assert.equal(cached.size, 5, "four reference photos and the render");
  assert.equal(JSON.stringify(nodes).includes("input_fidelity"), false);
});

test("an unknown quality keeps the Collage Board's own default", () => {
  const handoff = input({ quality: "ultra" });
  const { nodes } = buildWorkbenchGraph(handoff, blobsFor(handoff), { ...deps(), cacheBlob: () => "blob:x" });
  assert.equal(nodes[1].data.params.quality, defaultParams("collageBoard").quality);
});

test("the Workbench graph passes the Workbench's own export and import validation", async () => {
  const handoff = input();
  // Real PNG bytes (the importer sniffs them) in the real blob cache, so the
  // export finds the reference images.
  const png = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg=="),
    (character) => character.charCodeAt(0),
  );
  const blobs = new Map(handoffAssets(handoff, ORIGIN).map(({ url }) => [url, new Blob([png], { type: "image/png" })]));
  const { nodes, edges } = buildWorkbenchGraph(handoff, blobs, { ...deps(), cacheBlob: putBlob });
  const exported = await buildExportGraph(nodes, edges, { graphOnly: false });
  const validated = validateImport(JSON.parse(serializeExportGraph(exported)));
  assert.deepEqual(validated.warnings, []);
  assert.deepEqual(validated.nodes.map((node) => node.kind), ["references", "collageBoard", "exportDownload", "note"]);
  assert.equal(validated.edges.length, 2);
  assert.equal(validated.images.length, 4, "every reference photo travels with the graph");
});
