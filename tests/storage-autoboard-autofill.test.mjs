// Photo autofill, with every network request stubbed and recorded.
//
// The Smartsheet sync tries, per row, the sheet's embedded cell images
// (redeemed through /2.0/imageurls), then direct https links in an Image
// column, then image attachments; a row that already has a selected photo is
// skipped. It works one bounded slice of rows per call and hands back
// `remainingRowIds` until there are none, and a row that fails every source
// does not come back, so the loop ends.
//
// Single-row autofill promotes an existing candidate, then tries the row's
// reference link, and only with `useWebSearch === true` sends a PAID web
// search, reporting whether it did. Selection is never forced: a person's
// selected photo is never replaced and a rejected one is never chosen.
//
// Across the whole file: the Smartsheet token goes only to api.smartsheet.com,
// the OpenAI key only to api.openai.com, and every other host is fetched with
// no credentials at all.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

installWorkerEnv({
  DB: createFakeD1(),
  OUTPUTS: createFakeR2(),
  SMARTSHEET_ACCESS_TOKEN: { get: async () => "sheet-token" },
});

const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg=="),
  (character) => character.charCodeAt(0),
);
const OPENAI_KEY = "test-openai-key";

const COLUMNS = [
  { id: 21, title: "Primary Column", primary: true },
  { id: 22, title: "Unit Type" },
  { id: 23, title: "Room Type" },
  { id: 24, title: "Cost Code" },
  { id: 25, title: "Image" },
  { id: 26, title: "Reference" },
];
function sheetRow(id, itemName, { image, imageId, attachments } = {}) {
  const cells = [
    { columnId: 21, value: itemName, displayValue: itemName },
    { columnId: 22, value: "Penthouse", displayValue: "Penthouse" },
    { columnId: 23, value: "Primary Bath", displayValue: "Primary Bath" },
    { columnId: 24, value: "11 45", displayValue: "11 45" },
  ];
  if (image) cells.push({ columnId: 25, value: image, displayValue: image });
  if (imageId) cells.push({ columnId: 25, image: { id: imageId } });
  return { id, cells, ...(attachments ? { attachments } : {}) };
}

const TIER_SHEET = "1111111111111111";
const CAP_SHEET = "2222222222222222";
const INWARD_SHEET = "3333333333333333";
const sheets = {
  [TIER_SHEET]: {
    columns: COLUMNS,
    rows: [
      sheetRow(301, "Faucet A", { imageId: "img-301" }),
      sheetRow(302, "Faucet B", { image: "https://vendor.example/direct-302.png" }),
      sheetRow(303, "Faucet C", { attachments: [{ id: 9303, attachmentType: "FILE", mimeType: "image/png", name: "c.png" }] }),
      sheetRow(304, "Faucet D", { imageId: "img-304", image: "https://vendor.example/direct-304.png" }),
      sheetRow(305, "Faucet E", {
        imageId: "img-305",
        image: "https://fails.example/305.png",
        attachments: [{ id: 9305, attachmentType: "FILE", mimeType: "image/png", name: "e.png" }],
      }),
      sheetRow(306, "Faucet F", { image: "https://vendor.example/direct-306.png" }),
      sheetRow(307, "Faucet G"),
    ],
  },
  [CAP_SHEET]: {
    columns: COLUMNS,
    rows: [
      sheetRow(400, "Always fails", { imageId: "cap-bad" }),
      ...Array.from({ length: 45 }, (_, index) => sheetRow(401 + index, `Fixture ${index + 1}`, { imageId: `cap-${index + 1}` })),
    ],
  },
  // Every source on this row points inward: the signed URL Smartsheet hands
  // back, the direct link (by redirect), and the attachment's download URL.
  [INWARD_SHEET]: {
    columns: COLUMNS,
    rows: [
      sheetRow(501, "Inward", {
        imageId: "inward-1",
        image: "https://vendor.example/redirect-inward.png",
        attachments: [{ id: 9501, attachmentType: "FILE", mimeType: "image/png", name: "i.png" }],
      }),
    ],
  },
};
// Signed download URLs Smartsheet hands back: a third-party host, untrusted.
const SIGNED = {
  "img-301": "https://images.smartsheet.example/301.png",
  "img-304": "https://fails.example/304.png",
  "img-305": "https://fails.example/305-signed.png",
  "cap-bad": "https://fails.example/cap-bad.png",
  "inward-1": "https://169.254.169.254/latest/meta-data/s.png",
};

const requests = [];
let redeemBatches = [];
const png = () => new Response(TINY_PNG, { headers: { "content-type": "image/png" } });
const ODIN_MATCH = {
  title: "Odin Faucet",
  pageUrl: "https://vendor.example/odin",
  imageUrl: "https://vendor.example/odin.png",
  sourceLabel: "Brizo",
  official: true,
  confidence: 90,
  reason: "SKU match",
};
// What the stubbed web search answers; a test may swap it for untrusted URLs.
let searchCandidates = [ODIN_MATCH];
// Hosts a guarded fetch must never reach, whatever pointed at them.
const INTERNAL_HOSTS = new Set(["127.0.0.1", "169.254.169.254", "localhost", "[::1]"]);

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method ?? "GET").toUpperCase();
  const authorization = new Headers(init.headers).get("authorization");
  requests.push({ method, host: url.host, path: url.pathname, authorization });

  if (url.host === "api.smartsheet.com") {
    const sheetMatch = url.pathname.match(/^\/2\.0\/sheets\/(\d+)$/);
    if (method === "GET" && sheetMatch && sheets[sheetMatch[1]]) return Response.json(sheets[sheetMatch[1]]);
    if (method === "POST" && url.pathname === "/2.0/imageurls") {
      const ids = JSON.parse(init.body).map((entry) => entry.imageId);
      redeemBatches.push(ids);
      return Response.json({
        imageUrls: ids.map((imageId) => ({ imageId, url: SIGNED[imageId] ?? `https://images.smartsheet.example/${imageId}.png` })),
      });
    }
    const attachment = url.pathname.match(/\/attachments\/(\d+)$/);
    if (attachment) {
      if (attachment[1] === "9303") return Response.json({ url: "https://files.smartsheet.example/9303.png" });
      if (attachment[1] === "9501") return Response.json({ url: "https://localhost/a.png" });
      return new Response("gone", { status: 404 });
    }
    return new Response("unexpected smartsheet call", { status: 500 });
  }
  if (url.host === "api.openai.com") {
    return Response.json({ output_text: JSON.stringify({ candidates: searchCandidates }) });
  }
  if (url.host === "fails.example") return new Response("nope", { status: 500 });
  if (url.pathname === "/page") {
    return new Response('<html><head><meta property="og:image" content="https://vendor.example/og.png"></head></html>', {
      headers: { "content-type": "text/html" },
    });
  }
  // A public page that names internal addresses as its images.
  if (url.pathname === "/inward-page") {
    return new Response(
      '<html><head><meta property="og:image" content="https://169.254.169.254/latest/meta-data/x.png">'
        + '<meta name="twitter:image" content="http://127.0.0.1/y.png"></head></html>',
      { headers: { "content-type": "text/html" } },
    );
  }
  // A public image link that redirects inward.
  if (url.pathname === "/redirect-inward.png") {
    return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/z.png" } });
  }
  if (url.pathname.endsWith(".png")) return png();
  return new Response("not found", { status: 404 });
};

const projects = await import("../app/lib/autoboard-projects.ts");
const photos = await import("../app/lib/autoboard-photos.ts");
const { POST: photosRoute } = await import("../app/api/autoboard/projects/[id]/photos/route.ts");

function since(from) {
  return requests.slice(from);
}

function rowId(project, itemName) {
  const row = project.rows.find((entry) => entry.itemName === itemName);
  assert.ok(row, itemName);
  return row.rowId;
}

async function statusesByRow(projectId) {
  const byRow = {};
  for (const photo of await photos.listProjectPhotos(projectId)) (byRow[photo.rowId] ??= []).push(photo.status);
  return byRow;
}

function withOpenAIKey(t, value) {
  const previous = process.env.OPENAI_API_KEY;
  if (value === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = value;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
}

test("the sheet sync tries cell images, then direct links, then attachments, and skips selected rows", async () => {
  const project = await projects.createProject({ name: "Tiers", sheetId: TIER_SHEET });
  const keep = await photos.ingestUploadedPhoto(project.id, rowId(project, "Faucet F"), {
    mimeType: "image/png",
    dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  });
  await photos.setPhotoStatus(keep.id, "selected");

  const from = requests.length;
  const result = await projects.syncProjectSmartsheetPhotos(project.id);
  assert.deepEqual(result, { checkedRows: 7, syncedRows: 4, selectedRows: 4, ingestedPhotos: 4, remainingRowIds: [] });

  const byRow = await statusesByRow(project.id);
  for (const name of ["Faucet A", "Faucet B", "Faucet C", "Faucet D"]) assert.deepEqual(byRow[rowId(project, name)], ["selected"], name);
  assert.equal(byRow[rowId(project, "Faucet E")], undefined, "every source failed");
  assert.deepEqual(byRow[rowId(project, "Faucet F")], ["selected"], "the person's selection stands");
  assert.equal(byRow[rowId(project, "Faucet G")], undefined);

  const paths = since(from).map((entry) => `${entry.host}${entry.path}`);
  assert.ok(paths.includes("images.smartsheet.example/301.png"), "tier 1: the redeemed cell image");
  assert.ok(paths.includes("vendor.example/direct-302.png"), "tier 2: the direct link");
  assert.ok(paths.includes("files.smartsheet.example/9303.png"), "tier 3: the attachment");
  assert.ok(paths.includes("fails.example/304.png") && paths.includes("vendor.example/direct-304.png"), "a failed cell image falls through to the link");
  assert.equal(paths.includes("vendor.example/direct-306.png"), false, "a selected row costs nothing");
});

test("the sync works a bounded slice per call and the cursor loop ends, even with a row that always fails", async () => {
  const project = await projects.createProject({ name: "Cap", sheetId: CAP_SHEET });
  assert.equal(project.rows.length, 46);
  redeemBatches = [];
  const calls = [];
  let rowIds;
  for (let guard = 0; guard < 10; guard += 1) {
    const result = await projects.syncProjectSmartsheetPhotos(project.id, rowIds ? { rowIds } : {});
    calls.push(result);
    if (!result.remainingRowIds.length) break;
    rowIds = result.remainingRowIds;
  }
  // Ten rows of real work per call keeps the worst case at about half the
  // Worker's subrequest budget (see SMARTSHEET_SYNC_ROWS_PER_CALL).
  assert.equal(photos.SMARTSHEET_SYNC_ROWS_PER_CALL, 10);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map((call) => call.checkedRows), [10, 10, 10, 10, 6]);
  assert.deepEqual(calls.map((call) => call.remainingRowIds.length), [36, 26, 16, 6, 0]);
  assert.equal(calls.reduce((sum, call) => sum + call.selectedRows, 0), 45);
  assert.equal(redeemBatches.length, 5, "one redeem POST per call");
  for (const batch of redeemBatches) {
    assert.ok(batch.length <= photos.SMARTSHEET_SYNC_ROWS_PER_CALL * 2, `redeemed ${batch.length} ids in one call`);
  }
  const byRow = await statusesByRow(project.id);
  assert.equal(byRow[rowId(project, "Always fails")], undefined);

  // A fresh full pass only re-tries the failing row and still ends.
  const again = await projects.syncProjectSmartsheetPhotos(project.id);
  assert.equal(again.syncedRows, 0);
  assert.deepEqual(again.remainingRowIds, []);
});

test("rows outside the project are dropped from the cursor", async () => {
  const project = await projects.createProject({ name: "Cursor", sheetId: TIER_SHEET });
  const result = await projects.syncProjectSmartsheetPhotos(project.id, { rowIds: ["999999", "not-a-row"] });
  assert.deepEqual(result, { checkedRows: 0, syncedRows: 0, selectedRows: 0, ingestedPhotos: 0, remainingRowIds: [] });
});

test("a sync with autoSelect off collects photos without selecting any", async () => {
  const project = await projects.createProject({ name: "No select", sheetId: TIER_SHEET });
  const result = await projects.syncProjectSmartsheetPhotos(project.id, { autoSelect: false });
  assert.equal(result.selectedRows, 0);
  const statuses = Object.values(await statusesByRow(project.id)).flat();
  assert.ok(statuses.length > 0);
  assert.deepEqual([...new Set(statuses)], ["candidate"]);
});

test("a project with no sheet syncs nothing and reads no token", async () => {
  const project = await projects.createBlankProject({ name: "Blank" });
  const from = requests.length;
  assert.deepEqual(await projects.syncProjectSmartsheetPhotos(project.id), {
    checkedRows: 0, syncedRows: 0, selectedRows: 0, ingestedPhotos: 0, remainingRowIds: [],
  });
  assert.deepEqual(since(from), []);
});

async function blankRow(name, reference = "") {
  const project = await projects.createBlankProject({ name });
  const added = await projects.addProjectRow(project.id, {
    itemName: "Odin Faucet",
    sku: "BR-1",
    unitType: "Penthouse",
    roomType: "Primary Bath",
    costCode: "11 45",
    reference,
  });
  const detail = await projects.getProject(project.id);
  return { projectId: project.id, row: detail.rows.find((entry) => entry.rowId === added.added.rowId) };
}

test("web search is not sent unless asked for with exactly true", async (t) => {
  withOpenAIKey(t, OPENAI_KEY);
  const { projectId, row } = await blankRow("No search");
  const from = requests.length;
  for (const useWebSearch of [undefined, false, "true", 1]) {
    const result = await photos.autofillProjectRowPhoto({ projectId, row, useWebSearch });
    assert.equal(result.webSearchIssued, false);
    assert.equal(result.status, "none_found");
  }
  assert.equal(since(from).some((entry) => entry.host === "api.openai.com"), false);
});

test("web search with no key configured says so and sends nothing", async (t) => {
  withOpenAIKey(t, undefined);
  const { projectId, row } = await blankRow("No key");
  const from = requests.length;
  const result = await photos.autofillProjectRowPhoto({ projectId, row, useWebSearch: true });
  assert.equal(result.webSearchIssued, false);
  assert.equal(result.webSearchError, "Web search needs an OpenAI API key, and none is configured on this deployment.");
  assert.deepEqual(since(from), []);
});

test("web search, when asked for, is sent once and its photo is selected", async (t) => {
  withOpenAIKey(t, OPENAI_KEY);
  const { projectId, row } = await blankRow("Search");
  const from = requests.length;
  const result = await photos.autofillProjectRowPhoto({ projectId, row, useWebSearch: true });
  assert.equal(result.webSearchIssued, true);
  assert.equal(result.status, "autofilled");
  assert.equal(result.sourceUsed, "web_search");
  const openai = since(from).filter((entry) => entry.host === "api.openai.com");
  assert.equal(openai.length, 1);
  assert.equal(openai[0].authorization, `Bearer ${OPENAI_KEY}`);
});

test("the reference link is tried first; an http link is retried as https; search is then not sent", async (t) => {
  withOpenAIKey(t, OPENAI_KEY);
  const { projectId, row } = await blankRow("Reference", "http://vendor.example/page");
  const from = requests.length;
  const result = await photos.autofillProjectRowPhoto({ projectId, row, useWebSearch: true });
  assert.equal(result.status, "autofilled");
  assert.equal(result.sourceUsed, "reference_url");
  assert.equal(result.webSearchIssued, false);
  const paths = since(from).map((entry) => `${entry.host}${entry.path}`);
  assert.deepEqual(paths, ["vendor.example/page", "vendor.example/og.png"]);
});

test("the http-to-https retry does not get past the fetch guard", async () => {
  for (const reference of ["http://127.0.0.1/x.png", "http://169.254.169.254/latest/meta-data/", "http://localhost/a.png"]) {
    const { projectId, row } = await blankRow("Guarded", reference);
    const from = requests.length;
    const result = await photos.autofillProjectRowPhoto({ projectId, row });
    assert.equal(result.status, "none_found");
    assert.ok(result.referenceError, reference);
    assert.deepEqual(since(from), [], `${reference} was requested`);
  }
});

function internalRequests(from) {
  return since(from).filter((entry) => INTERNAL_HOSTS.has(entry.host));
}

test("a public page whose images point inward is read, and nothing inward is requested", async () => {
  const { projectId, row } = await blankRow("Inward page", "https://vendor.example/inward-page");
  const from = requests.length;
  const result = await photos.autofillProjectRowPhoto({ projectId, row });
  assert.equal(result.status, "none_found");
  assert.ok(result.referenceError);
  assert.deepEqual(since(from).map((entry) => `${entry.host}${entry.path}`), ["vendor.example/inward-page"]);
  assert.deepEqual(internalRequests(from), []);
  assert.deepEqual(await photos.listProjectPhotos(projectId), []);
});

test("web search answers that point inward are never requested", async (t) => {
  withOpenAIKey(t, OPENAI_KEY);
  searchCandidates = [
    { ...ODIN_MATCH, imageUrl: "https://169.254.169.254/latest/meta-data/q.png" },
    { ...ODIN_MATCH, imageUrl: "https://localhost/q.png" },
    { ...ODIN_MATCH, imageUrl: "http://127.0.0.1/q.png" },
    { ...ODIN_MATCH, imageUrl: "https://vendor.example/redirect-inward.png" },
  ];
  t.after(() => {
    searchCandidates = [ODIN_MATCH];
  });
  const { projectId, row } = await blankRow("Inward search");
  const from = requests.length;
  const result = await photos.autofillProjectRowPhoto({ projectId, row, useWebSearch: true });
  assert.equal(result.webSearchIssued, true);
  assert.equal(result.status, "none_found");
  assert.ok(result.webSearchError);
  assert.deepEqual(internalRequests(from), []);
  assert.deepEqual(await photos.listProjectPhotos(projectId), []);
});

test("a sheet row whose signed URL, link redirect and attachment all point inward stores nothing and requests nothing inward", async () => {
  const project = await projects.createProject({ name: "Inward sheet", sheetId: INWARD_SHEET });
  const from = requests.length;
  const result = await projects.syncProjectSmartsheetPhotos(project.id);
  assert.deepEqual(result, { checkedRows: 1, syncedRows: 0, selectedRows: 0, ingestedPhotos: 0, remainingRowIds: [] });
  const paths = since(from).map((entry) => `${entry.host}${entry.path}`);
  assert.ok(paths.includes("vendor.example/redirect-inward.png"), "the public first hop is requested");
  assert.deepEqual(internalRequests(from), []);
  assert.deepEqual(await photos.listProjectPhotos(project.id), []);
});

test("an existing candidate is promoted with no network call; a selection is never replaced", async () => {
  const { projectId, row } = await blankRow("Existing");
  const first = await photos.ingestPhotoFromUrl(projectId, row.rowId, "https://vendor.example/first.png");
  assert.equal(first.status, "candidate", "a plain ingest never selects");
  const from = requests.length;
  const promoted = await photos.autofillProjectRowPhoto({ projectId, row });
  assert.equal(promoted.status, "selected_existing");
  const again = await photos.autofillProjectRowPhoto({ projectId, row, useWebSearch: true });
  assert.equal(again.status, "already_selected");
  assert.equal(again.photo.id, first.id);
  assert.deepEqual(since(from), []);
});

test("a photo a person rejected is never chosen, even when the link serves it again", async () => {
  const { projectId, row } = await blankRow("Rejected", "https://vendor.example/rejected.png");
  const rejected = await photos.ingestPhotoFromUrl(projectId, row.rowId, "https://vendor.example/rejected.png");
  await photos.setPhotoStatus(rejected.id, "rejected");
  const result = await photos.autofillProjectRowPhoto({ projectId, row });
  assert.equal(result.status, "none_found");
  assert.equal(result.referenceError, "The reference link gave no usable photo.");
  assert.deepEqual((await statusesByRow(projectId))[row.rowId], ["rejected"]);
});

test("the photos route sends a web search only for useWebSearch: true", async (t) => {
  withOpenAIKey(t, OPENAI_KEY);
  const { projectId, row } = await blankRow("Route");
  const call = (body) =>
    photosRoute(
      new Request("http://localhost/api/autoboard/projects/x/photos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );
  const from = requests.length;
  const unasked = await (await call({ action: "autofill-row", rowId: row.rowId, useWebSearch: "true" })).json();
  assert.equal(unasked.webSearchIssued, false);
  assert.equal(since(from).some((entry) => entry.host === "api.openai.com"), false);
  const asked = await (await call({ action: "autofill-row", rowId: row.rowId, useWebSearch: true })).json();
  assert.equal(asked.webSearchIssued, true);
  const missing = await call({ action: "autofill-row", rowId: "no-such-row" });
  assert.equal(missing.status, 404);
});

test("discover reports what a URL offers and stores nothing", async () => {
  const { projectId } = await blankRow("Discover");
  assert.deepEqual(await photos.discoverPhotoUrls("https://vendor.example/page"), { kind: "page", urls: ["https://vendor.example/og.png"] });
  assert.deepEqual(await photos.listProjectPhotos(projectId), []);
});

test("credentials only ever went to their own API", () => {
  assert.ok(requests.length > 0);
  for (const entry of requests) {
    if (entry.authorization === "Bearer sheet-token") assert.equal(entry.host, "api.smartsheet.com", JSON.stringify(entry));
    else if (entry.authorization === `Bearer ${OPENAI_KEY}`) assert.equal(entry.host, "api.openai.com", JSON.stringify(entry));
    else assert.equal(entry.authorization, null, JSON.stringify(entry));
    if (entry.host === "api.smartsheet.com") assert.equal(entry.authorization, "Bearer sheet-token");
  }
});
