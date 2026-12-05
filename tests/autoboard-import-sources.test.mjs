// Untrusted inputs the Review Boards import reads: a vendor page's JSON-LD
// (photo discovery), an uploaded or pasted CSV, and a Smartsheet read through
// the column-mapping path. Each is bounded, never throws on hostile input
// beyond a refusal meant to be shown, and reaches the boards through the same
// row path the CLI reader uses.
//
// Runs against app/lib/autoboard directly (the shared core).

import assert from "node:assert/strict";
import { test } from "node:test";

import { boardIdFor, boardTypesForRoom } from "../app/lib/autoboard/match.ts";
import { MAX_DISCOVERED_IMAGES, extractImageUrls } from "../app/lib/autoboard/photo-sources.ts";
import {
  fetchSheetWithAttachments,
  fetchSmartsheetAttachmentUrl,
  listSheets,
  redeemSmartsheetImageUrls,
} from "../app/lib/autoboard/sheet-write.ts";
import {
  MAX_CSV_CELL_CHARS,
  MAX_CSV_CHARS,
  MAX_CSV_COLUMNS,
  MAX_CSV_ROWS,
  inspectCsv,
  inspectSheetResponse,
  inspectSmartsheet,
  loadSmartsheetRows,
  normalizeRoomLabel,
  parseCsv,
  parseCsvLimited,
} from "../app/lib/autoboard/source.ts";

const PAGE = "https://shop.example.com/products/pendant-42";
const ldScript = (value) => `<script type="application/ld+json">${typeof value === "string" ? value : JSON.stringify(value)}</script>`;
const page = (...parts) => `<!doctype html><html><head>${parts.join("\n")}</head><body></body></html>`;
const elapsed = (fn) => {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
};

// ---------------------------------------------------------------------------
// JSON-LD photo discovery
// ---------------------------------------------------------------------------

test("a product page's JSON-LD images are discovered: strings, arrays and ImageObjects, at any depth", () => {
  const html = page(
    ldScript({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebPage", name: "Pendant 42" },
        {
          "@type": "Product",
          image: ["https://cdn.example.com/hero.jpg", "/images/side.jpg"],
          offers: { "@type": "Offer", image: { "@type": "ImageObject", contentUrl: "https://cdn.example.com/offer.jpg", url: "https://cdn.example.com/not-this.jpg" } },
          isRelatedTo: { "@type": "Product", image: { "@type": "ImageObject", url: "https://cdn.example.com/related.jpg" } },
        },
      ],
    }),
  );
  assert.deepEqual(extractImageUrls(html, PAGE), [
    "https://cdn.example.com/hero.jpg",
    "https://shop.example.com/images/side.jpg",
    "https://cdn.example.com/offer.jpg",
    "https://cdn.example.com/related.jpg",
  ]);
});

test("JSON-LD only fills in after the page's own social tags, de-duplicated against them", () => {
  const html = page(
    ldScript({ "@type": "Product", image: ["https://cdn.example.com/og.jpg", "https://cdn.example.com/ld.jpg"] }),
    '<meta property="og:image" content="https://cdn.example.com/og.jpg">',
    '<meta name="twitter:image" content="https://cdn.example.com/card.jpg">',
  );
  assert.deepEqual(extractImageUrls(html, PAGE), [
    "https://cdn.example.com/og.jpg",
    "https://cdn.example.com/card.jpg",
    "https://cdn.example.com/ld.jpg",
  ]);

  // A page whose social tags already fill the grid offers exactly what it did
  // before JSON-LD was read.
  const full = Array.from({ length: MAX_DISCOVERED_IMAGES }, (_, index) => `<meta property="og:image" content="https://cdn.example.com/og-${index}.jpg">`);
  const withLd = page(...full, ldScript({ "@type": "Product", image: "https://cdn.example.com/ld.jpg" }));
  assert.deepEqual(extractImageUrls(withLd, PAGE), extractImageUrls(page(...full), PAGE));
});

test("JSON-LD values pass the same guard as a meta tag's", () => {
  const html = page(
    ldScript({
      "@type": "Product",
      image: [
        "http://cdn.example.com/plain-http.jpg",
        "https://169.254.169.254/latest/meta-data/",
        "https://localhost/x.jpg",
        "https://printer.local/x.jpg",
        "product image coming soon",
        "",
        42,
        null,
        { "@type": "ImageObject" },
        { contentUrl: 7, url: "https://cdn.example.com/fallback.jpg" },
        ["https://cdn.example.com/nested-array-is-not-an-image.jpg"],
        "https://cdn.example.com/ok.jpg?w=800&amp;h=800",
      ],
    }),
  );
  assert.deepEqual(extractImageUrls(html, PAGE), [
    "https://cdn.example.com/fallback.jpg",
    "https://cdn.example.com/ok.jpg?w=800&h=800",
  ]);
});

test("only application/ld+json scripts are read, and a malformed block is skipped, not fatal", () => {
  const html = page(
    '<script type="application/json">{"image":"https://cdn.example.com/not-ld.jpg"}</script>',
    "<script>var image = 'https://cdn.example.com/inline.jpg';</script>",
    '<script type="application/ld+json">{"image": "https://cdn.example.com/broken.jpg",</script>',
    `<script TYPE=' Application/LD+JSON '>${JSON.stringify({ image: "https://cdn.example.com/good.jpg" })}</script>`,
  );
  assert.deepEqual(extractImageUrls(html, PAGE), ["https://cdn.example.com/good.jpg"]);

  // Text whose lowercase is longer than itself ("İ" lowercases to two code
  // units) does not shift where a block is read from.
  const turkish = `<title>${"İSTANBUL ".repeat(50)}</title>${ldScript({ image: "https://cdn.example.com/after.jpg" })}`;
  assert.deepEqual(extractImageUrls(page(turkish), PAGE), ["https://cdn.example.com/after.jpg"]);
});

test("hostile JSON-LD is bounded: depth, breadth, block size, block count", () => {
  // Depth: an image 16 levels down is read, one 17 levels down is not, and a
  // block nested thousands deep (still under the size bound) is walked no
  // deeper than that — never near the stack's limit. Built as text:
  // JSON.stringify itself overflows on objects this deep.
  const image = '{"image":"https://cdn.example.com/deep.jpg"}';
  const inObjects = (levels) => `${'{"child":'.repeat(levels)}${image}${"}".repeat(levels)}`;
  const inArrays = (levels) => `${"[".repeat(levels)}${image}${"]".repeat(levels)}`;
  for (const nest of [inObjects, inArrays]) {
    assert.deepEqual(extractImageUrls(page(ldScript(nest(16))), PAGE), ["https://cdn.example.com/deep.jpg"]);
    assert.deepEqual(extractImageUrls(page(ldScript(nest(17))), PAGE), []);
  }
  const deepText = inObjects(15_000);
  assert.ok(deepText.length < 200_000, "under the block size bound, so the depth bound is what stops it");
  const deepRun = elapsed(() => extractImageUrls(page(ldScript(deepText)), PAGE));
  assert.deepEqual(deepRun.value, []);
  assert.deepEqual(extractImageUrls(page(ldScript(inArrays(50_000))), PAGE), []);

  // A huge image array: the result is still capped, and the walk stops early.
  const wide = { image: Array.from({ length: 5_000 }, (_, index) => `https://cdn.example.com/${index}.jpg`) };
  const wideRun = elapsed(() => extractImageUrls(page(ldScript(wide)), PAGE));
  assert.equal(wideRun.value.length, MAX_DISCOVERED_IMAGES);
  assert.equal(wideRun.value[0], "https://cdn.example.com/0.jpg");

  // A block over the size bound is not parsed at all.
  const oversized = { image: "https://cdn.example.com/big.jpg", padding: "x".repeat(250_000) };
  assert.deepEqual(extractImageUrls(page(ldScript(oversized)), PAGE), []);

  // Only the first 20 blocks are read.
  const blocks = Array.from({ length: 20 }, () => ldScript("{not json"));
  assert.deepEqual(extractImageUrls(page(...blocks, ldScript({ image: "https://cdn.example.com/21st.jpg" })), PAGE), []);
  assert.deepEqual(
    extractImageUrls(page(...blocks.slice(1), ldScript({ image: "https://cdn.example.com/20th.jpg" })), PAGE),
    ["https://cdn.example.com/20th.jpg"],
  );

  // A wide object: more small subtrees than the node budget. The object's own
  // image is read before its children; an image past the budget is not.
  const keys = Object.fromEntries(Array.from({ length: 8_000 }, (_, index) => [`k${index}`, { n: index }]));
  assert.deepEqual(extractImageUrls(page(ldScript({ ...keys, image: "https://cdn.example.com/w.jpg" })), PAGE), [
    "https://cdn.example.com/w.jpg",
  ]);
  assert.deepEqual(extractImageUrls(page(ldScript({ ...keys, last: { image: "https://cdn.example.com/late.jpg" } })), PAGE), []);

  for (const run of [deepRun, wideRun]) assert.ok(run.ms < 2_000, `${run.ms}ms`);
});

test("a page of unterminated script tags costs one pass, not one per tag", () => {
  const html = '<script type="application/ld+json">'.repeat(40_000);
  const run = elapsed(() => extractImageUrls(html, PAGE));
  assert.deepEqual(run.value, []);
  assert.ok(run.ms < 2_000, `${run.ms}ms`);
  const noClose = `<script type="application/ld+json" ${"a".repeat(200_000)}`;
  assert.deepEqual(extractImageUrls(noClose, PAGE), []);
});

// ---------------------------------------------------------------------------
// Room labels: established board ids never move
// ---------------------------------------------------------------------------

// Every label below had room boards at HEAD (867fb9a). [sheet label, HEAD's
// normalized label, HEAD's room-board ids for unit "Penthouse"], generated
// from HEAD's own source.ts/match.ts and frozen here. A project's notes,
// titles, removed-board entries and paid renders are keyed by these ids, so
// none may change — not even the casing or '#' of the label, which shows in
// the board's title and decides which rows group together.
const ESTABLISHED_ROOM_LABELS = [
  ["  Kitchen  ", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  [" Primary   Bath ", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["BATH 2", "BATH 2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["BATHROOM  2", "Bath 2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["Bath", "Bath", ["penthouse-bath-fixture", "penthouse-bath-tile"]],
  ["Bath #2", "Bath #2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["Bath 2", "Bath 2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["Bath Accessories", "Bath Accessories", ["penthouse-bath-accessories-fixture", "penthouse-bath-accessories-tile"]],
  ["Bathroom", "Bath", ["penthouse-bath-fixture", "penthouse-bath-tile"]],
  ["Bathroom # 3", "Bath # 3", ["penthouse-bath-3-fixture", "penthouse-bath-3-tile"]],
  ["Bathroom #2", "Bath #2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["Bathroom 2", "Bath 2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["KITCHEN", "KITCHEN", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["Kitchen", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["Kitchen Pendant", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["POWDER", "POWDER", ["penthouse-powder-fixture", "penthouse-powder-tile"]],
  ["POWDER BATHROOM", "POWDER BATHROOM", ["penthouse-powder-bathroom-fixture", "penthouse-powder-bathroom-tile"]],
  ["POWDER ROOM", "POWDER ROOM", ["penthouse-powder-room-fixture", "penthouse-powder-room-tile"]],
  ["PRIMARY BATH", "PRIMARY BATH", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["PRIMARY BATHROOM", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["Powder", "Powder", ["penthouse-powder-fixture", "penthouse-powder-tile"]],
  ["Powder #2", "Powder #2", ["penthouse-powder-2-fixture", "penthouse-powder-2-tile"]],
  ["Powder 2", "Powder 2", ["penthouse-powder-2-fixture", "penthouse-powder-2-tile"]],
  ["Powder Bath", "Powder Bath", ["penthouse-powder-bath-fixture", "penthouse-powder-bath-tile"]],
  ["Powder Bathroom", "Powder Bathroom", ["penthouse-powder-bathroom-fixture", "penthouse-powder-bathroom-tile"]],
  ["Powder Room", "Powder Room", ["penthouse-powder-room-fixture", "penthouse-powder-room-tile"]],
  ["Primary Bath", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["Primary Bath #1", "Primary Bath #1", ["penthouse-primary-bath-1-fixture", "penthouse-primary-bath-1-tile"]],
  ["Primary Bath 1", "Primary Bath 1", ["penthouse-primary-bath-1-fixture", "penthouse-primary-bath-1-tile"]],
  ["Primary Bath Suite", "Primary Bath Suite", ["penthouse-primary-bath-suite-fixture", "penthouse-primary-bath-suite-tile"]],
  ["Primary Bathroom", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["Primary Bathroom 1", "Primary Bathroom 1", ["penthouse-primary-bathroom-1-fixture", "penthouse-primary-bathroom-1-tile"]],
  ["SECONDARY BATHROOM", "Secondary Bath", ["penthouse-secondary-bath-fixture", "penthouse-secondary-bath-tile"]],
  ["Secondary Bath", "Secondary Bath", ["penthouse-secondary-bath-fixture", "penthouse-secondary-bath-tile"]],
  ["Secondary Bath #2", "Secondary Bath #2", ["penthouse-secondary-bath-2-fixture", "penthouse-secondary-bath-2-tile"]],
  ["Secondary Bathroom", "Secondary Bath", ["penthouse-secondary-bath-fixture", "penthouse-secondary-bath-tile"]],
  ["Secondary Bathroom 2", "Secondary Bathroom 2", ["penthouse-secondary-bathroom-2-fixture", "penthouse-secondary-bathroom-2-tile"]],
  ["bath", "bath", ["penthouse-bath-fixture", "penthouse-bath-tile"]],
  ["bath  2", "bath 2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["bath#2", "bath#2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["bathroom 2", "Bath 2", ["penthouse-bath-2-fixture", "penthouse-bath-2-tile"]],
  ["kitchen", "kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["kitchen  pendant", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["powder", "powder", ["penthouse-powder-fixture", "penthouse-powder-tile"]],
  ["powder bath", "powder bath", ["penthouse-powder-bath-fixture", "penthouse-powder-bath-tile"]],
  ["powder room", "powder room", ["penthouse-powder-room-fixture", "penthouse-powder-room-tile"]],
  ["primary bath", "primary bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["primary bath 1", "primary bath 1", ["penthouse-primary-bath-1-fixture", "penthouse-primary-bath-1-tile"]],
  ["primary bathroom", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["secondary bath", "secondary bath", ["penthouse-secondary-bath-fixture", "penthouse-secondary-bath-tile"]],
];

// Labels with NO room board at HEAD that the wider rules now give one. Some
// merge into a room that already has boards ("Master Bath" joins Primary
// Bath): that is the feature, since until now those rows reached no room
// board at all.
const NEWLY_BOARDED_ROOM_LABELS = [
  ["Chef Kitchen", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["Chef's Kitchen", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["Ensuite", "Ensuite", ["penthouse-ensuite-fixture", "penthouse-ensuite-tile"]],
  ["Ensuite Bath", "Ensuite Bath", ["penthouse-ensuite-bath-fixture", "penthouse-ensuite-bath-tile"]],
  ["Ensuite Bathroom", "Ensuite Bath", ["penthouse-ensuite-bath-fixture", "penthouse-ensuite-bath-tile"]],
  ["Guest Bath", "Guest Bath", ["penthouse-guest-bath-fixture", "penthouse-guest-bath-tile"]],
  ["Guest Bath #2", "Guest Bath 2", ["penthouse-guest-bath-2-fixture", "penthouse-guest-bath-2-tile"]],
  ["Guest Bathroom", "Guest Bath", ["penthouse-guest-bath-fixture", "penthouse-guest-bath-tile"]],
  ["Half Bath", "Powder Room", ["penthouse-powder-room-fixture", "penthouse-powder-room-tile"]],
  ["Half Bathroom", "Powder Room", ["penthouse-powder-room-fixture", "penthouse-powder-room-tile"]],
  ["Hall Bathroom", "Hall Bath", ["penthouse-hall-bath-fixture", "penthouse-hall-bath-tile"]],
  ["Kids Bath", "Kids Bath", ["penthouse-kids-bath-fixture", "penthouse-kids-bath-tile"]],
  ["Kitchen Island", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["Main Kitchen", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["Master Bath", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["Master Bathroom", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
  ["Pool Bath", "Pool Bath", ["penthouse-pool-bath-fixture", "penthouse-pool-bath-tile"]],
  ["chef's kitchen", "Kitchen", ["penthouse-kitchen-material", "penthouse-kitchen-appliance"]],
  ["ensuite", "ensuite", ["penthouse-ensuite-fixture", "penthouse-ensuite-tile"]],
  ["guest bathroom", "guest Bath", ["penthouse-guest-bath-fixture", "penthouse-guest-bath-tile"]],
  ["half bathroom", "Powder Room", ["penthouse-powder-room-fixture", "penthouse-powder-room-tile"]],
  ["master bath", "Primary Bath", ["penthouse-primary-bath-fixture", "penthouse-primary-bath-tile"]],
];

// No room board then or now.
const STILL_UNBOARDED_ROOM_LABELS = [
  ["Living Room", "Living Room"],
  ["Bedroom 2", "Bedroom 2"],
  ["Bathhouse", "Bathhouse"],
  ["Guest Bathroom #2", "Guest Bathroom 2"],
];

const roomBoardIds = (label) =>
  boardTypesForRoom(label).map((collageType) => boardIdFor("Penthouse", normalizeRoomLabel(label), collageType));

test("every label that had room boards keeps exactly its label and board ids", () => {
  for (const [label, normalized, ids] of ESTABLISHED_ROOM_LABELS) {
    assert.equal(normalizeRoomLabel(label), normalized, JSON.stringify(label));
    assert.deepEqual(roomBoardIds(label), ids, JSON.stringify(label));
  }
});

test("labels with no room board before may now get one", () => {
  for (const [label, normalized, ids] of NEWLY_BOARDED_ROOM_LABELS) {
    assert.equal(normalizeRoomLabel(label), normalized, JSON.stringify(label));
    assert.deepEqual(roomBoardIds(label), ids, JSON.stringify(label));
  }
  for (const [label, normalized] of STILL_UNBOARDED_ROOM_LABELS) {
    assert.equal(normalizeRoomLabel(label), normalized, JSON.stringify(label));
    assert.deepEqual(roomBoardIds(label), [], JSON.stringify(label));
  }
});

test("a normalized room label normalizes to itself", () => {
  const tables = [ESTABLISHED_ROOM_LABELS, NEWLY_BOARDED_ROOM_LABELS, STILL_UNBOARDED_ROOM_LABELS];
  for (const [label] of tables.flat()) {
    const once = normalizeRoomLabel(label);
    assert.equal(normalizeRoomLabel(once), once, JSON.stringify(label));
  }
});

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const CSV_SAMPLES = [
  "a,b,c\n1,2,3\n",
  "a,b\r\n1,2\r\n",
  "﻿Room,Item\nKitchen,Pendant",
  'a,b\n"quoted, comma","line\nbreak"\n"say ""hi""",x\n',
  "a,b\n\n , \n1,2\n,\n",
  'a\n""\n"x"',
  "only-header",
  "a,b,c\n1\n1,2,3,4\n",
  "",
  "\n\n",
];

test("parseCsvLimited reads exactly what parseCsv reads, within the bounds", () => {
  for (const text of CSV_SAMPLES) assert.deepEqual(parseCsvLimited(text), parseCsv(text), JSON.stringify(text));
});

test("parseCsvLimited refuses at the first bound crossed", () => {
  const limits = { maxRows: 3, maxColumns: 4, maxCellChars: 10 };
  // Rows: a header plus three data rows fit; a fourth does not. Blank rows
  // are not rows.
  assert.equal(parseCsvLimited("h\n1\n\n2\n3\n", limits).length, 4);
  assert.throws(() => parseCsvLimited("h\n1\n2\n3\n4\n", limits), /more than 3 rows/);
  // Columns.
  assert.equal(parseCsvLimited("a,b,c,d\n", limits)[0].length, 4);
  assert.throws(() => parseCsvLimited("a,b,c,d,e\n", limits), /more than 4 columns/);
  // Cell length, counted after unquoting.
  assert.deepEqual(parseCsvLimited('h\n"""quoted"""\n', limits)[1], ['"quoted"']);
  assert.throws(() => parseCsvLimited(`h\n${"x".repeat(11)}\n`, limits), /longer than 10 characters/);
  assert.throws(() => parseCsvLimited(`h\n"${"y".repeat(11)}`, limits), /longer than 10 characters/);
});

test("inspectCsv enforces the default bounds", () => {
  assert.equal(MAX_CSV_ROWS, 10_000);
  assert.equal(MAX_CSV_COLUMNS, 400);
  assert.equal(MAX_CSV_CELL_CHARS, 4_000);
  assert.throws(() => inspectCsv({ csvText: "x".repeat(MAX_CSV_CHARS + 1) }), /5 MB or smaller/);
  const header = "Room,Item Name\n";
  const rows = (count) => `${header}${"Kitchen,Pendant\n".repeat(count)}`;
  assert.equal(inspectCsv({ csvText: rows(MAX_CSV_ROWS) }).rows.length, MAX_CSV_ROWS);
  assert.throws(() => inspectCsv({ csvText: rows(MAX_CSV_ROWS + 1) }), /more than 10000 rows/);
  const wide = `${Array.from({ length: MAX_CSV_COLUMNS + 1 }, (_, index) => `c${index}`).join(",")}\n`;
  assert.throws(() => inspectCsv({ csvText: `${wide}x\n` }), /more than 400 columns/);
  assert.throws(() => inspectCsv({ csvText: `${header}Kitchen,${"p".repeat(MAX_CSV_CELL_CHARS + 1)}\n` }), /longer than 4000 characters/);
  assert.throws(() => inspectCsv({ csvText: "   " }), /Upload a CSV/);
  assert.throws(() => inspectCsv({ csvText: "Room,Item Name\n" }), /header row and at least one data row/);
});

test("CSV rows reach the boards through the sheet reader's own normalization", () => {
  const csvText = [
    "Row ID,Room,Item Name,SKU,Qty,Skip",
    "R-1,Bathroom #2,  Kohler   Purist Faucet ,K-1,2,",
    "R-1,Primary Bathroom,Oak Vanity,OV-1,,",
    "manual-7,Kitchen,Pendant,P-1,1,",
    "bad id!,Kitchen,Range,R-48,1,",
    ",Kitchen,Hood,H-1,1,x",
    "csv-5,Kitchen,Dishwasher,D-1,1,",
  ].join("\n");
  const result = inspectCsv({ csvText, fileName: "  Finish   Schedule.csv " });
  assert.deepEqual(result.missingRequired, []);
  assert.equal(result.source, "csv:Finish Schedule.csv");
  assert.equal(inspectCsv({ csvText }).source, "csv:pasted");
  assert.deepEqual(
    result.rows.map((entry) => [entry.rowId, entry.unitType, entry.roomLabel, entry.roomOriginal, entry.itemName, entry.qty]),
    [
      // "Bathroom #2" had boards before the wider room rules, as "Bath #2", so
      // it keeps that label (see ESTABLISHED_ROOM_LABELS above).
      ["R-1", "Residence", "Bath #2", "Bathroom #2", "Kohler Purist Faucet", 2],
      ["R-1-2", "Residence", "Primary Bath", "Primary Bathroom", "Oak Vanity", 1],
      ["csv-3", "Residence", "Kitchen", "Kitchen", "Pendant", 1],
      ["csv-4", "Residence", "Kitchen", "Kitchen", "Range", 1],
      // An explicit id that collides with an earlier row's positional one is
      // made unique, never shared.
      ["csv-5-2", "Residence", "Kitchen", "Kitchen", "Dishwasher", 1],
    ],
  );
  assert.deepEqual(result.gaps.ignoredRows.map((entry) => [entry.rowId, entry.itemName]), [["csv-5", "Hood"]]);
});

// ---------------------------------------------------------------------------
// Smartsheet through the column-mapping path
// ---------------------------------------------------------------------------

const SHEET = {
  version: 12,
  columns: [
    { id: 101, title: "Product Name", primary: true },
    { id: 102, title: "Unit Type", hidden: true },
    { id: 103, title: "Room Type" },
    { id: 104, title: "Cost Code" },
    { id: 105, title: "SKU" },
    { id: 106, title: "Qty" },
    { id: 107, title: "Reference" },
    { id: 108, title: "Agent Ignore", type: "CHECKBOX" },
    { id: 109, title: "Status" },
  ],
  rows: [
    {
      id: 1,
      cells: [
        { columnId: 101, value: "Kohler Purist Faucet" },
        { columnId: 102, value: "Penthouse" },
        { columnId: 103, value: "Bathroom 2" },
        { columnId: 104, value: "11 45 Plumbing Fixtures M" },
        { columnId: 105, value: "K-1" },
        { columnId: 106, value: 2 },
        { columnId: 107, value: "https://example.com/k-1" },
        { columnId: 109, value: "Alternative" },
      ],
    },
    {
      id: 2,
      cells: [
        { columnId: 101, value: "Archived Pendant" },
        { columnId: 102, value: "Penthouse" },
        { columnId: 103, value: "Kitchen" },
        { columnId: 104, value: "26 51 Interior Lighting E" },
        { columnId: 105, value: "AP-1" },
        { columnId: 108, value: true },
      ],
    },
    {
      id: 3,
      cells: [
        { columnId: 101, value: "Text-ticked Sconce" },
        { columnId: 102, value: "Penthouse" },
        { columnId: 103, value: "Kitchen" },
        { columnId: 104, value: "26 51 Interior Lighting E" },
        { columnId: 105, value: "S-1" },
        { columnId: 108, displayValue: "true" },
      ],
    },
    {
      id: 4,
      cells: [
        { columnId: 101, value: "Marked x, which the CLI reads as unticked" },
        { columnId: 102, value: "Simplex" },
        { columnId: 103, value: "Kitchen" },
        { columnId: 104, value: "09 00 Finishes M" },
        { columnId: 105, value: "X-1" },
        { columnId: 108, value: "x" },
      ],
    },
    { id: 5, cells: [{ columnId: 101, value: "No unit" }, { columnId: 103, value: "Kitchen" }] },
    { id: 6, parentId: 1, cells: [{ columnId: 102, value: "Penthouse" }] },
  ],
};

function fakeFetch(sheet) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: init?.headers?.Authorization });
    return new Response(JSON.stringify(sheet), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetchImpl, calls };
}

test("a sheet the CLI reader can read is read exactly as the CLI reads it", async () => {
  const cli = await loadSmartsheetRows({ token: "t", sheetId: "42", fetchImpl: fakeFetch(SHEET).fetchImpl });
  const web = inspectSheetResponse(SHEET, { sheetId: "42" });
  assert.deepEqual(web.rows, cli.rows);
  assert.deepEqual(web.gaps.ignoredRows, cli.gaps.ignoredRows);
  assert.deepEqual(web.gaps.blankUnitRows, cli.gaps.blankUnitRows);
  assert.equal(web.source, cli.source);
  assert.deepEqual(web.missingRequired, []);
  // The CLI mapping: no status column, the hidden Unit Type column included.
  assert.equal(web.detectedMap.status, undefined);
  assert.equal(web.detectedMap.unitType, "102");
  assert.equal(web.columns.find((column) => column.key === "102").hidden, true);
  assert.deepEqual(web.rows.map((entry) => entry.rowId), ["1", "4"]);
  assert.deepEqual(web.gaps.ignoredRows.map((entry) => entry.rowId), ["2", "3"]);
});

test("a person's column choice wins over the detected one", () => {
  const mapped = inspectSheetResponse(SHEET, { columnMap: { status: "Status", unitType: "" } });
  assert.equal(mapped.effectiveMap.status, "109");
  assert.equal(mapped.effectiveMap.unitType, undefined);
  const first = mapped.rows.find((entry) => entry.rowId === "1");
  assert.equal(first.status, "alternative");
  assert.equal(first.unitType, "Residence", "no unit column: one residence");
});

test("a sheet the CLI reader would refuse is read through the broader aliases", () => {
  const sheet = {
    columns: [
      { id: 1, title: "Finish / Item Name" },
      { id: 2, title: "Space" },
      { id: 3, title: "Unit", hidden: false },
      { id: 4, title: "Ignore" },
    ],
    rows: [
      { id: 10, cells: [{ columnId: 1, value: "Oak Floor" }, { columnId: 2, value: "Kitchen" }, { columnId: 3, value: "sf" }] },
      { id: 11, cells: [{ columnId: 1, value: "Tile" }, { columnId: 2, value: "Bathroom #3" }, { columnId: 3, value: "sf" }, { columnId: 4, value: "yes" }] },
    ],
  };
  const result = inspectSheetResponse(sheet, { sheetId: "7" });
  assert.equal(result.detectedMap.itemName, "1");
  assert.equal(result.detectedMap.roomType, "2");
  assert.equal(result.detectedMap.unitType, undefined, "a units-of-measure column is not a unit type");
  assert.deepEqual(result.rows.map((entry) => [entry.rowId, entry.unitType, entry.roomLabel]), [["10", "Residence", "Kitchen"]]);
  assert.deepEqual(result.gaps.ignoredRows.map((entry) => entry.rowId), ["11"]);
});

test("the token goes to the Smartsheet API only, with the sheet id encoded into the path", async () => {
  const { fetchImpl, calls } = fakeFetch(SHEET);
  await inspectSmartsheet({ token: "secret-token", sheetId: "12/../34?x=1", fetchImpl });
  assert.deepEqual(calls, [
    {
      url: "https://api.smartsheet.com/2.0/sheets/12%2F..%2F34%3Fx%3D1?pageSize=10000",
      authorization: "Bearer secret-token",
    },
  ]);
  await assert.rejects(() => inspectSmartsheet({ token: "", sheetId: "1", fetchImpl }), /SMARTSHEET_ACCESS_TOKEN/);
});

test("the sheet listing, attachment and embedded-image calls send the token to the Smartsheet API alone", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", authorization: init.headers?.Authorization, body: init.body });
    if (url.endsWith("/sheets?includeAll=true")) {
      return Response.json({ data: [{ id: 1, name: "Older", modifiedAt: "2026-01-01T00:00:00Z" }, { id: 2, name: "Newer", modifiedAt: "2026-06-01T00:00:00Z" }, { name: "no id" }] });
    }
    if (url.endsWith("/imageurls")) {
      const asked = JSON.parse(init.body);
      return Response.json({ imageUrls: asked.map(({ imageId }) => ({ imageId, url: `https://s3.example-cdn.com/${imageId}?sig=1` })) });
    }
    if (url.includes("/attachments/")) return Response.json({ url: " https://s3.example-cdn.com/attachment.jpg?sig=2 " });
    return Response.json({ columns: [], rows: [] });
  };

  const sheets = await listSheets({ token: "tok", fetchImpl });
  assert.deepEqual(sheets.map((sheet) => [sheet.id, sheet.name]), [["2", "Newer"], ["1", "Older"]]);

  await fetchSheetWithAttachments({ token: "tok", sheetId: "9/../1", fetchImpl });

  // 250 ids, two of them repeated or blank: three batches of at most 100.
  const imageIds = [...Array.from({ length: 250 }, (_, index) => `img-${index}`), "img-0", "  "];
  const redeemed = await redeemSmartsheetImageUrls({ token: "tok", imageIds, fetchImpl });
  assert.equal(redeemed.size, 250);
  assert.equal(redeemed.get("img-7"), "https://s3.example-cdn.com/img-7?sig=1");

  const attachment = await fetchSmartsheetAttachmentUrl({ token: "tok", sheetId: "9", attachmentId: "5#frag", fetchImpl });
  assert.equal(attachment, "https://s3.example-cdn.com/attachment.jpg?sig=2");

  // Every request went to the API host with the token; none to the download
  // URLs the API handed back (those are the caller's to fetch, without it).
  for (const call of calls) {
    assert.ok(call.url.startsWith("https://api.smartsheet.com/2.0/"), call.url);
    assert.equal(call.authorization, "Bearer tok");
  }
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url.slice("https://api.smartsheet.com/2.0".length)}`),
    [
      "GET /sheets?includeAll=true",
      "GET /sheets/9%2F..%2F1?include=attachments&pageSize=10000",
      "POST /imageurls",
      "POST /imageurls",
      "POST /imageurls",
      "GET /sheets/9/attachments/5%23frag",
    ],
  );
  assert.deepEqual(
    calls.filter((call) => call.method === "POST").map((call) => JSON.parse(call.body).length),
    [100, 100, 50],
  );
});
