// preview_json is stored in origin/main's shape (autoboard-projects.ts,
// storableProjectJson): no slot or unfilled-slot `candidates`, no `custom`
// flag. Nothing reads it back; the live preview is derived on every read and
// keeps all of them. Storing them would count against the 800,000-byte cap a
// project row can hold, and for a large sheet that is the difference between
// storing and being refused.
//
// The fixture is ~1,100 rows of realistic size: under the cap as origin/main
// stored it, over the cap with the full preview. Every path that writes a
// project row is exercised: supplied rows, CSV, sheet create, sheet refresh,
// blank.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const DB = createFakeD1();
installWorkerEnv({ DB, OUTPUTS: createFakeR2(), SMARTSHEET_ACCESS_TOKEN: { get: async () => "sheet-token" } });

const CAP = 800_000;
const ROW_COUNT = 1_100;

const UNITS = ["Simplex A", "Simplex B", "Duplex Down", "Duplex Up", "Penthouse"];
const ROOMS = [
  ["Kitchen", [
    ["11 30 Appliances", "Fisher & Paykel Series 7 Integrated Refrigerator 36in"],
    ["11 45 Plumbing Fixtures", "Brizo Litze Pull-Down Kitchen Faucet Luxe Gold"],
    ["09 30 Tile", "Fireclay Tile 2x8 Gloss Backsplash Tile Magnolia"],
    ["26 51 Lighting", "Visual Comfort Pendant 12in Aged Brass"],
    ["09 00 Hardware", "Rejuvenation Cabinet Pull 6in Aged Brass"],
    ["12 30 Cabinetry", "Custom Rift White Oak Cabinetry Natural"],
    ["06 40 Countertops", "Calacatta Gold Quartz Countertop 3cm"],
  ]],
  ["Primary Bath", [
    ["11 45 Plumbing Fixtures", "Kohler Purist Widespread Bathroom Faucet Vibrant Brushed Nickel"],
    ["11 45 Plumbing Fixtures", "Kohler Rain Showerhead 10in Brushed Nickel"],
    ["11 45 Plumbing Fixtures", "Kohler Purist Valve Trim Brushed Nickel"],
    ["09 30 Tile", "Porcelanosa Marmol Carrara Wall Tile 12x24"],
    ["09 30 Tile", "Porcelanosa Floor Tile Hexagon Matte"],
    ["26 51 Lighting", "Schoolhouse Vanity Light Three Light Brass"],
    ["09 00 Hardware", "Emtek Cabinet Knob Satin Brass"],
    ["12 30 Cabinetry", "Floating Vanity Walnut 48in"],
  ]],
  ["Secondary Bath", [
    ["11 45 Plumbing Fixtures", "Delta Trinsic Single Handle Faucet Matte Black"],
    ["11 45 Plumbing Fixtures", "Delta Showerhead Matte Black"],
    ["09 30 Tile", "Bedrosians Cloe Wall Tile White 2.5x8"],
    ["09 30 Tile", "Bedrosians Floor Tile Penny Round"],
    ["26 51 Lighting", "Wall Sconce Black Globe"],
  ]],
  ["Powder", [
    ["11 45 Plumbing Fixtures", "Waterworks Wall Mount Faucet Unlacquered Brass"],
    ["26 51 Lighting", "Apparatus Sconce Brass"],
    ["09 30 Tile", "Zellige Wall Tile Weathered White"],
  ]],
  ["Living", [
    ["26 51 Lighting", "Lindsey Adelman Chandelier Seven Globe Brass"],
    ["26 51 Lighting", "Flos Recessed Downlight 4in"],
    ["09 64 Flooring", "Wide Plank White Oak Flooring 9in"],
  ]],
];

// A schedule as a sheet reads: every unit has every room, and later passes add
// options for the same slots, so slots have competition (candidates).
function scheduleRows(count) {
  const rows = [];
  let n = 0;
  for (let pass = 0; n < count; pass += 1) {
    for (const unitType of UNITS) {
      for (const [roomType, items] of ROOMS) {
        for (const [costCode, name] of items) {
          if (n >= count) return rows;
          n += 1;
          rows.push({
            rowId: String(6_391_628_162_879_364 + n),
            status: n % 7 === 0 ? "alternative" : "preferred",
            unitType,
            roomType,
            costCode,
            itemName: pass ? `${name} - option ${pass}` : name,
            sku: `SKU-${n}-${costCode.slice(0, 5).replace(/\s/g, "")}`,
            qty: 1,
            reference: `https://www.fergusonhome.com/product/s${1_600_000 + n}`,
          });
        }
      }
    }
  }
  return rows;
}

const RAW_ROWS = scheduleRows(ROW_COUNT);

// The same schedule as a Smartsheet sheet, for the create and refresh paths.
const SHEET_ID = "4444444444444444";
const COLUMNS = [
  { id: 1, title: "Item Name", primary: true },
  { id: 2, title: "Unit Type" },
  { id: 3, title: "Room Type" },
  { id: 4, title: "Cost Code" },
  { id: 5, title: "SKU" },
  { id: 6, title: "Qty" },
  { id: 7, title: "Reference" },
  { id: 8, title: "Status" },
];
const SHEET = {
  id: Number(SHEET_ID),
  columns: COLUMNS,
  rows: RAW_ROWS.map((row) => ({
    id: Number(row.rowId),
    cells: [
      [1, row.itemName], [2, row.unitType], [3, row.roomType], [4, row.costCode],
      [5, row.sku], [6, row.qty], [7, row.reference], [8, row.status],
    ].map(([columnId, value]) => ({ columnId, value, displayValue: String(value) })),
  })),
};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method ?? "GET").toUpperCase();
  if (url.host === "api.smartsheet.com" && method === "GET" && url.pathname === `/2.0/sheets/${SHEET_ID}`) {
    return Response.json(SHEET);
  }
  throw new Error(`unexpected request ${method} ${url}`);
};

const projects = await import("../app/lib/autoboard-projects.ts");
const { previewBoards } = await import("../app/lib/autoboard/preview.ts");

async function storedRow(id) {
  return DB.prepare("SELECT rows_json, preview_json FROM autoboard_projects WHERE id = ?").bind(id).first();
}

function slotLists(preview) {
  return preview.boards.flatMap((board) => [...board.slots, ...board.unfilledSlots]);
}

// What was stored is within the cap, has none of the new-only fields, and the
// full preview of the same rows would NOT have fitted: the fixture really is
// in the window this fix opens.
async function assertStoredSlim(projectId) {
  const stored = await storedRow(projectId);
  const storedBytes = stored.rows_json.length + stored.preview_json.length;
  assert.ok(storedBytes <= CAP, `stored ${storedBytes} bytes, over the cap`);

  const preview = JSON.parse(stored.preview_json);
  assert.ok(preview.boards.length > 0);
  assert.equal(slotLists(preview).some((slot) => "candidates" in slot), false, "no candidates stored");
  assert.equal(preview.boards.some((board) => "custom" in board), false, "no custom flag stored");

  const fullPreviewBytes = JSON.stringify(previewBoards(JSON.parse(stored.rows_json))).length;
  assert.ok(
    stored.rows_json.length + fullPreviewBytes > CAP,
    `the full preview would have stored ${stored.rows_json.length + fullPreviewBytes} bytes; the fixture is too small to prove anything`,
  );
  return storedBytes;
}

test("supplied rows that fitted on origin/main still store, and the stored preview has no candidates", async () => {
  const project = await projects.createProjectFromRows({ name: "Large rows", rows: RAW_ROWS });
  assert.equal(project.rows.length, ROW_COUNT);
  await assertStoredSlim(project.id);

  // The preview served on read is derived, and keeps every field.
  const live = await projects.getProject(project.id);
  assert.ok(slotLists(live.preview).some((slot) => Array.isArray(slot.candidates) && slot.candidates.length > 0));
});

test("a large CSV stores in the same slim shape", async () => {
  const header = "Item Name,Unit Type,Room Type,Cost Code,SKU,Qty,Reference";
  const lines = RAW_ROWS.map((row) =>
    [row.itemName, row.unitType, row.roomType, row.costCode, row.sku, row.qty, row.reference]
      .map((value) => `"${String(value).replace(/"/g, '""')}"`)
      .join(","),
  );
  const project = await projects.createCsvProject({ name: "Large CSV", csvText: `${header}\n${lines.join("\n")}\n` });
  assert.equal(project.rows.length, ROW_COUNT);
  await assertStoredSlim(project.id);
});

test("a large sheet stores on create and again on refresh", async () => {
  const project = await projects.createProject({ name: "Large sheet", sheetId: SHEET_ID });
  assert.equal(project.rows.length, ROW_COUNT);
  await assertStoredSlim(project.id);

  const refreshed = await projects.refreshProject(project.id);
  assert.equal(refreshed.rows.length, ROW_COUNT);
  await assertStoredSlim(project.id);
});

test("a blank project stores the same shape", async () => {
  const project = await projects.createBlankProject({ name: "Blank" });
  const stored = await storedRow(project.id);
  assert.equal(stored.rows_json, "[]");
  const preview = JSON.parse(stored.preview_json);
  assert.deepEqual(preview.boards, []);
});
