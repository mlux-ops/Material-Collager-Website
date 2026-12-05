// The Review Boards studio's shared-core pieces, as the incoming build tested
// them: CSV and Smartsheet staging with a column map, declared boards, the
// slot swap, per-stage staleness, the widened slot rules, Smartsheet image
// references, and the batch-render helpers.
//
// Brought in from the incoming build and adapted to the port. Where the port
// decided differently, the assertion states the port's behaviour and says
// why. Each test here adds at least one case to what the earlier layers'
// tests cover (autoboard-custom-boards, -import-sources, -batch-render).
//
// Runs against app/lib/autoboard directly (the shared core).

import test from "node:test";
import assert from "node:assert/strict";

import {
  autoDetectColumnMap,
  extractSmartsheetRowImageRefs,
  inspectCsv,
  inspectSmartsheet,
  normalizedRow,
  validateColumnMap,
} from "../app/lib/autoboard/source.ts";
import { extractImageUrls } from "../app/lib/autoboard/photo-sources.ts";
import { redeemSmartsheetImageUrls } from "../app/lib/autoboard/sheet-write.ts";
import { buildBoards } from "../app/lib/autoboard/match.ts";
import { previewBoards } from "../app/lib/autoboard/preview.ts";
import {
  swapSlotWinnerPins,
  validateCustomBoard,
} from "../app/lib/autoboard/row-edits.ts";
import {
  renderOptionsHash,
  renderRecordIsStale,
  resolveRenderOptions,
  selectionHash,
} from "../app/lib/autoboard/render-options.ts";
import {
  BATCH_QUALITY_OPTIONS,
  BATCH_STYLE_OPTIONS,
  deselectReadyBoardIds,
  formatBatchRenderSummary,
  reconcileSelectedBoardIds,
  runBoundedBatch,
  selectReadyBoardIds,
  toggleBoardSelection,
} from "../app/lib/autoboard/batch-render.ts";

test("autoDetectColumnMap and inspectCsv handle non-standard finish schedule headers and custom remaps", () => {
  const csv = [
    "Floorplan,Space,Finish / Specification,CSI Division,Model #,Cut Sheet Link",
    "Penthouse,Main Kitchen,Calacatta Viola Quartz Countertop,12 36,CV-100,https://example.com/marble",
    "Penthouse,Main Kitchen,Brizo Litze Pull-Down Kitchen Faucet,11 45,63053LF-BL,https://example.com/faucet",
  ].join("\n");

  const inspected = inspectCsv({ csvText: csv, fileName: "belmont.csv" });
  assert.equal(inspected.missingRequired.length, 0);
  assert.equal(inspected.effectiveMap.unitType, "Floorplan");
  assert.equal(inspected.effectiveMap.roomType, "Space");
  assert.equal(inspected.effectiveMap.itemName, "Finish / Specification");
  assert.equal(inspected.rows.length, 2);
  assert.equal(inspected.rows[0].roomLabel, "Kitchen");

  // Unrecognized arbitrary column names trigger needsColumnMapping until mapped
  const customCsv = [
    "ColA,ColB,ColC,ColD",
    "Unit B,Master Bath,Kohler Purist Basin Faucet,K-14402-4",
  ].join("\n");
  const unmapped = inspectCsv({ csvText: customCsv });
  assert.deepEqual(unmapped.missingRequired, ["roomType", "itemName"]);
  assert.equal(unmapped.rows.length, 0);

  const customMap = validateColumnMap({
    unitType: "ColA",
    roomType: "ColB",
    itemName: "ColC",
    sku: "ColD",
  });
  const mapped = inspectCsv({ csvText: customCsv, columnMap: customMap });
  assert.equal(mapped.missingRequired.length, 0);
  assert.equal(mapped.rows.length, 1);
  assert.equal(mapped.rows[0].unitType, "Unit B");
  assert.equal(mapped.rows[0].roomLabel, "Primary Bath");
  assert.equal(mapped.rows[0].sku, "K-14402-4");
});

test("inspectSmartsheet maps by column id or column title and preserves sample rows", async () => {
  const sheet = {
    id: 999,
    version: 7,
    name: "651 Belmont Finish Schedule",
    columns: [
      { id: 101, title: "Residence Tier" },
      { id: 102, title: "Area" },
      { id: 103, title: "Material Selection", primary: true },
      { id: 104, title: "Part Number" },
    ],
    rows: [
      {
        id: 5001,
        rowNumber: 1,
        cells: [
          { columnId: 101, displayValue: "Penthouse" },
          { columnId: 102, displayValue: "Primary Bathroom" },
          { columnId: 103, displayValue: "Waterworks Henry Lavatory Faucet" },
          { columnId: 104, displayValue: "HNL301" },
        ],
      },
    ],
  };

  const detected = autoDetectColumnMap(
    sheet.columns.map((c) => ({ key: String(c.id), title: c.title, primary: c.primary })),
  );
  assert.equal(detected.itemName, "103"); // primary column fallback

  const explicitMap = validateColumnMap({
    unitType: "101",
    roomType: "102",
    itemName: "103",
    sku: "104",
  });
  const staged = await inspectSmartsheet({
    token: "test-token",
    sheetId: "999",
    columnMap: explicitMap,
    fetchImpl: async () => new Response(JSON.stringify(sheet), { status: 200 }),
  });
  assert.equal(staged.missingRequired.length, 0);
  assert.equal(staged.rows.length, 1);
  assert.equal(staged.rows[0].unitType, "Penthouse");
  assert.equal(staged.rows[0].roomLabel, "Primary Bath");
  assert.equal(staged.rows[0].sku, "HNL301");
  assert.equal(staged.sampleRows[0]["103"], "Waterworks Henry Lavatory Faucet");
});

test("validateCustomBoard enforces Kitchen, Bath, and Lighting board types only and supports isolated alternates", () => {
  const validBathAlt = validateCustomBoard({
    unitType: "Penthouse",
    roomLabel: "Primary Bath — Alt 1",
    collageType: "bathroom_fixture_collage",
    title: "PH Primary Bath — Warm Brass Alt",
    isolateScope: true,
  });
  assert.equal(validBathAlt.unitType, "Penthouse");
  assert.equal(validBathAlt.roomLabel, "Primary Bath — Alt 1");
  assert.equal(validBathAlt.isolateScope, true);

  assert.throws(
    () =>
      validateCustomBoard({
        unitType: "Penthouse",
        roomLabel: "Living Room",
        collageType: "kitchen_material_palette",
      }),
    /Kitchen room label/i,
  );

  assert.throws(
    () =>
      validateCustomBoard({
        unitType: "Penthouse",
        roomLabel: "Kitchen",
        collageType: "living_room_collage",
      }),
    /not a supported Kitchen, Bath, or Lighting/i,
  );

  // Isolated custom board stays visible at 0 slots and unlocks buildBoards at 1 imaged slot
  const altRow = normalizedRow({
    rowId: "alt-faucet-1",
    itemName: "Kohler Purist Brushed Brass Lavatory Faucet",
    unitType: "Penthouse",
    roomType: "Primary Bath — Alt 1",
    costCode: "11 45",
  });
  const mainLightRow = normalizedRow({
    rowId: "alt-sconce-1",
    itemName: "Visual Comfort Vanity Sconce",
    unitType: "Penthouse",
    roomType: "Primary Bath — Alt 1",
    costCode: "26 51",
  });

  const pins = new Map([["alt-faucet-1", { collageType: "bathroom_fixture_collage", slotId: "vanity_faucet" }]]);
  const preview = previewBoards([altRow, mainLightRow], {
    pins,
    customBoards: [validBathAlt],
  });

  // Should NOT spawn a companion bathroom_tile_collage for Primary Bath — Alt 1
  const altBoards = preview.boards.filter((b) => b.roomLabel === "Primary Bath — Alt 1");
  assert.equal(altBoards.length, 1);
  assert.equal(altBoards[0].id, validBathAlt.id);
  assert.equal(altBoards[0].custom, true);

  // And isolated scope must NOT leak alt-sconce-1 onto unit-wide All Rooms lighting
  const unitLighting = preview.boards.find((b) => b.collageType === "lighting_collage");
  assert.equal(unitLighting, undefined);

  const built = buildBoards([altRow], {
    pins,
    customBoards: [validBathAlt],
    resolveImages: (rowId) => (rowId === "alt-faucet-1" ? ["/api/autoboard/photos/p1"] : []),
  });
  assert.equal(built.boards.length, 1);
  assert.equal(built.boards[0].id, validBathAlt.id);
});

test("previewBoards attaches conflict and substitute candidates on slots and swapSlotWinnerPins flips winner cleanly", () => {
  const rows = [
    normalizedRow({
      rowId: "faucet-pref",
      itemName: "Kohler Purist Lavatory Faucet",
      unitType: "Unit A",
      roomType: "Primary Bath",
      costCode: "11 45",
      status: "preferred",
    }),
    normalizedRow({
      rowId: "faucet-comp",
      itemName: "Brizo Levoir Lavatory Faucet",
      unitType: "Unit A",
      roomType: "Primary Bath",
      costCode: "11 45",
      status: "",
    }),
    normalizedRow({
      rowId: "faucet-sub",
      itemName: "Delta Trinsic Lavatory Faucet",
      unitType: "Unit A",
      roomType: "Primary Bath",
      costCode: "11 45",
      status: "alternative",
    }),
  ];

  // The candidates are the live preview's. The copy stored in a project's
  // preview_json drops them (autoboard-stored-preview.test.mjs) to stay under
  // the 800,000-byte cap; the server derives the live preview, candidates
  // included, from the stored rows on every read.
  const preview1 = previewBoards(rows);
  const bathBoard1 = preview1.boards.find((b) => b.collageType === "bathroom_fixture_collage");
  assert.ok(bathBoard1);
  const faucetSlot1 = bathBoard1.slots.find((s) => s.slotId === "vanity_faucet");
  assert.ok(faucetSlot1);
  assert.equal(faucetSlot1.rowId, "faucet-pref");
  assert.equal(faucetSlot1.candidates?.length, 2);
  assert.deepEqual(
    faucetSlot1.candidates.map((c) => [c.rowId, c.kind]),
    [
      ["faucet-comp", "alternate"],
      ["faucet-sub", "substitute"],
    ],
  );

  // Swap to held-back substitute
  const pins = new Map([["faucet-pref", { collageType: "bathroom_fixture_collage", slotId: "vanity_faucet" }]]);
  const { clearRowIds, pin } = swapSlotWinnerPins({
    rows,
    pins,
    unitType: "Unit A",
    roomLabel: "Primary Bath",
    collageType: "bathroom_fixture_collage",
    slotId: "vanity_faucet",
    winnerRowId: "faucet-sub",
  });
  assert.deepEqual(clearRowIds, ["faucet-pref"]);
  for (const id of clearRowIds) pins.delete(id);
  pins.set("faucet-sub", pin);

  const preview2 = previewBoards(rows, { pins });
  const bathBoard2 = preview2.boards.find((b) => b.collageType === "bathroom_fixture_collage");
  const faucetSlot2 = bathBoard2.slots.find((s) => s.slotId === "vanity_faucet");
  assert.equal(faucetSlot2.rowId, "faucet-sub");
});

test("renderRecordIsStale evaluates Draft, Confirm, and Final renders against their own stage quality", () => {
  const sparseBoard = {
    id: "ph__kitchen__kitchen_material_palette",
    title: "PH Kitchen",
    collageType: "kitchen_material_palette",
    kindLabel: "Kitchen Material Palette",
    unitType: "PH",
    roomLabel: "Kitchen",
    renderOptions: {},
    items: [
      { slotId: "countertop", role: "countertop", name: "Marble", brand: "", images: ["/p1.png"] },
      { slotId: "faucet", role: "faucet", name: "Brizo Faucet", brand: "Brizo", images: ["/p2.png"] },
    ],
  };

  const selHash = selectionHash(sparseBoard, "");
  const draftRecord = {
    selectionHash: selHash,
    renderOptionsHash: renderOptionsHash(resolveRenderOptions(sparseBoard, "draft")),
  };
  const confirmRecord = {
    selectionHash: selHash,
    renderOptionsHash: renderOptionsHash(resolveRenderOptions(sparseBoard, "confirm")),
  };
  const finalRecord = {
    selectionHash: selHash,
    renderOptionsHash: renderOptionsHash(resolveRenderOptions(sparseBoard, "final")),
  };

  assert.equal(renderRecordIsStale(sparseBoard, draftRecord, "draft", ""), false);
  assert.equal(renderRecordIsStale(sparseBoard, confirmRecord, "confirm", ""), false);
  assert.equal(renderRecordIsStale(sparseBoard, finalRecord, "final", ""), false);

  // Confirm hash is NOT equal to Draft hash, proving stage-aware comparison is essential
  assert.notEqual(draftRecord.renderOptionsHash, confirmRecord.renderOptionsHash);
  assert.notEqual(confirmRecord.renderOptionsHash, finalRecord.renderOptionsHash);
});

test("faucets and cabinet hardware match when costCode is blank (unmapped CSV) or uses CSI Division 22 / 12", () => {
  const csvRows = [
    normalizedRow({
      rowId: "bath-faucet-csi22",
      itemName: "Kohler Purist Widespread Bathroom Sink Faucet",
      unitType: "Penthouse",
      roomType: "Primary Bath",
      costCode: "22-400",
    }),
    normalizedRow({
      rowId: "bath-pull-blank",
      itemName: "Emtek Brushed Brass Cabinet Pull",
      unitType: "Penthouse",
      roomType: "Primary Bath",
      costCode: "",
    }),
    normalizedRow({
      rowId: "kitchen-faucet-blank",
      itemName: "Brizo Litze Pull-Down Kitchen Faucet",
      unitType: "Penthouse",
      roomType: "Kitchen",
      costCode: "",
    }),
  ];

  const preview = previewBoards(csvRows);
  const bath = preview.boards.find((b) => b.collageType === "bathroom_fixture_collage");
  assert.ok(bath);
  assert.equal(bath.slots.find((s) => s.slotId === "vanity_faucet")?.rowId, "bath-faucet-csi22");
  assert.equal(bath.slots.find((s) => s.slotId === "cabinet_hardware")?.rowId, "bath-pull-blank");

  const kitchen = preview.boards.find((b) => b.collageType === "kitchen_material_palette");
  assert.ok(kitchen);
  assert.equal(kitchen.slots.find((s) => s.slotId === "faucet")?.rowId, "kitchen-faucet-blank");
});

test("single-family schedules with no Unit Type column or a UOM Unit column stage cleanly under Residence", () => {
  const singleFamilyCsv = [
    "Finish Name,Room,Product Code,Proposed Qty,Unit,Product URL",
    "Brizo Kintsu Widespread Lavatory Faucet,Primary bath,65006LF-GL,2,each,https://example.com/faucet",
    "Brizo Kintsu Thermostatic Valve Trim,Primary bath,T657110LF-GL,1,pair-kit,https://example.com/trim",
    "Brizo Kintsu Raincan Showerhead,Primary bath,RP81434GL,1,set,https://example.com/shower",
  ].join("\n");

  const staged = inspectCsv({ csvText: singleFamilyCsv, fileName: "2300-cullom.csv" });
  assert.equal(staged.missingRequired.length, 0);
  assert.equal(staged.effectiveMap.unitType, undefined);
  assert.equal(staged.effectiveMap.sku, "Product Code");
  assert.equal(staged.effectiveMap.qty, "Proposed Qty");
  assert.equal(staged.rows.length, 3);
  assert.ok(staged.rows.every((r) => r.unitType === "Residence"));

  const preview = previewBoards(staged.rows);
  const viable = preview.boards.filter((b) => b.slots.length >= 2);
  assert.equal(viable.length, 1);
  // Port: "Primary bath" already produced boards before the wider room rules,
  // so it keeps the sheet's own casing (the incoming build retitled it
  // "Primary Bath"). The id is the same either way; the label is what the
  // title shows and what groups rows, so it does not move.
  assert.equal(viable[0].id, "residence-primary-bath-fixture");
  assert.equal(viable[0].title, "Residence Primary bath Fixture Collage");
  assert.equal(viable[0].slots.length, 3);
});

test("extractImageUrls discovers OpenGraph, schema.org JSON-LD Product images, and blocks private hosts", () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <meta property="og:image" content="https://cdn.vendor.example/hero-faucet.jpg" />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Product",
            "name": "Brizo Kintsu Widespread Faucet",
            "image": [
              "https://cdn.vendor.example/hero-faucet.jpg",
              { "@type": "ImageObject", "contentUrl": "/media/faucet-angle.png" },
              "http://169.254.169.254/latest/meta-data/"
            ]
          }
        </script>
      </head>
    </html>
  `;

  const urls = extractImageUrls(html, "https://www.vendor.example/products/kintsu");
  assert.deepEqual(urls, [
    "https://cdn.vendor.example/hero-faucet.jpg",
    "https://www.vendor.example/media/faucet-angle.png",
  ]);
});

test("extractSmartsheetRowImageRefs ranks primary Image columns first and redeemSmartsheetImageUrls batches 100 IDs", async () => {
  const sheet = {
    columns: [
      { id: 10, title: "VC Image" },
      { id: 20, title: "Image" },
      { id: 30, title: "Reference" },
    ],
    rows: [
      {
        id: 701,
        cells: [
          { columnId: 10, image: { id: "vc-img-secondary" } },
          { columnId: 20, image: { id: "primary-cell-img" } },
          { columnId: 30, displayValue: "https://vendor.example/spec.pdf" },
        ],
        attachments: [
          { id: 9001, name: "cutsheet.pdf", attachmentType: "FILE", mimeType: "application/pdf" },
          { id: 9002, name: "swatch.webp", attachmentType: "FILE", mimeType: "image/webp" },
        ],
      },
      {
        id: 702,
        cells: [
          { columnId: 20, displayValue: "https://images.vendor.example/tile.png" },
        ],
      },
    ],
  };

  const refs = extractSmartsheetRowImageRefs(sheet);
  assert.equal(refs.length, 2);
  // Row 701: column 20 ("Image") must rank ahead of column 10 ("VC Image"), and only image attachments kept
  assert.deepEqual(refs[0], {
    rowId: "701",
    cellImageIds: ["primary-cell-img", "vc-img-secondary"],
    directUrls: [],
    attachmentIds: ["9002"],
  });
  // Row 702: direct https:// URL inside Image column captured
  assert.deepEqual(refs[1], {
    rowId: "702",
    cellImageIds: [],
    directUrls: ["https://images.vendor.example/tile.png"],
    attachmentIds: [],
  });

  // Verify 100-ID batching in redeemSmartsheetImageUrls
  const batches = [];
  const ids = Array.from({ length: 135 }, (_, idx) => `img-${idx + 1}`);
  const redeemed = await redeemSmartsheetImageUrls({
    token: "test-token",
    imageIds: ids,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "[]"));
      batches.push(parsed.length);
      return new Response(
        JSON.stringify({
          imageUrls: parsed.map((entry) => ({
            imageId: entry.imageId,
            url: `https://s3.smartsheet.example/${entry.imageId}.png`,
          })),
        }),
        { status: 200 },
      );
    },
  });
  assert.deepEqual(batches, [100, 35]);
  assert.equal(redeemed.size, 135);
  assert.equal(redeemed.get("img-1"), "https://s3.smartsheet.example/img-1.png");
  assert.equal(redeemed.get("img-135"), "https://s3.smartsheet.example/img-135.png");
});

test("batch-render helpers reconcile ready board selections and validate style/quality options", () => {
  assert.deepEqual(
    BATCH_STYLE_OPTIONS.map((o) => o.key),
    ["A", "B", "C"],
  );
  assert.deepEqual(
    BATCH_QUALITY_OPTIONS.map((o) => o.value),
    ["low", "medium", "high", "xhigh", "max", "auto"],
  );

  const ready = ["b-kitchen", "b-bath", "b-light"];
  let sel = new Set();
  sel = toggleBoardSelection(sel, "b-kitchen", ready);
  assert.deepEqual([...sel], ["b-kitchen"]);

  // Non-ready board IDs are ignored
  sel = toggleBoardSelection(sel, "b-empty", ready);
  assert.deepEqual([...sel], ["b-kitchen"]);

  // Select all visible ready boards, then deselect a filtered subset
  sel = selectReadyBoardIds(sel, ["b-bath", "b-light"]);
  assert.deepEqual([...sel].sort(), ["b-bath", "b-kitchen", "b-light"]);

  sel = deselectReadyBoardIds(sel, ["b-bath"]);
  assert.deepEqual([...sel].sort(), ["b-kitchen", "b-light"]);

  // Reconcile drops boards that ceased to be ready
  const reconciled = reconcileSelectedBoardIds(sel, ["b-kitchen"]);
  assert.deepEqual([...reconciled], ["b-kitchen"]);

  // A quality override resolves through resolveRenderOptions. Port: the batch
  // does not render with an override; the server resolves the asked quality
  // this way, saves it to the board, and renders from what is saved
  // (renderProjectBoard; autoboard-render-quality.test.mjs).
  const board = {
    id: "b-kitchen",
    title: "Residence Kitchen",
    collageType: "kitchen_material_palette",
    kindLabel: "Kitchen Material Palette",
    unitType: "Residence",
    roomLabel: "Kitchen",
    renderOptions: {},
    items: [],
  };
  assert.equal(resolveRenderOptions(board, "draft", { quality: "high" }).quality, "high");
  assert.equal(resolveRenderOptions(board, "draft", { quality: "medium" }).quality, "medium");
  assert.equal(resolveRenderOptions(board, "draft", { quality: "low" }).quality, "low");
});

test("runBoundedBatch executes boards simultaneously up to concurrency limit, isolates failures, and a stop starts nothing new", async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const started = [];

  const result = await runBoundedBatch(
    ["b1", "b2", "b3", "b4", "b5"],
    3,
    async (id) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      if (id === "b3") throw new Error("Simulated upstream error");
      return `render-${id}`;
    },
    {
      onItemStart: (id) => started.push(id),
    },
  );

  assert.equal(started.length, 5);
  assert.equal(peakInFlight, 3);
  assert.equal(result.aborted, false);
  assert.equal(result.succeeded.length, 4);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].item, "b3");
  assert.deepEqual(result.notStarted, []);
  assert.match(
    formatBatchRenderSummary({
      succeededCount: result.succeeded.length,
      failedCount: result.failed.length,
      notStartedCount: result.notStarted.length,
      total: 5,
      aborted: result.aborted,
      quality: "medium",
      variant: "B",
      firstError: result.failed[0].error,
    }),
    /Rendered 4 of 5 boards \(1 failed — Simulated upstream error\)/,
  );

  // A stop raised while a1 is in flight: a1 still lands as rendered (it was
  // sent, so it may be billed), and nothing after it starts. Port: the
  // remaining items are listed as notStarted rather than the run being
  // reported as "stopped after" a count, and the summary says how many never
  // started.
  const controller = new AbortController();
  const abortedResult = await runBoundedBatch(
    ["a1", "a2", "a3", "a4"],
    1,
    async (id) => {
      if (id === "a1") {
        controller.abort();
        return "ok-a1";
      }
      return `ok-${id}`;
    },
    { signal: controller.signal },
  );
  assert.equal(abortedResult.aborted, true);
  assert.equal(abortedResult.succeeded.length, 1);
  assert.deepEqual(abortedResult.notStarted, ["a2", "a3", "a4"]);
  assert.equal(
    formatBatchRenderSummary({
      succeededCount: abortedResult.succeeded.length,
      failedCount: abortedResult.failed.length,
      notStartedCount: abortedResult.notStarted.length,
      total: 4,
      aborted: true,
      quality: "high",
      variant: "C",
    }),
    "Batch render stopped: 1 of 4 boards rendered, 3 not started (Catalog (C) · High).",
  );
});
