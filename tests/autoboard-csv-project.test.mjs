// A project from a CSV schedule is stored like a sheet reading, through the
// same assertStorable cap on the stored rows and preview, so a CSV inside the
// CSV parser's own limits can still be refused for being too large to store.
// It has no sheet behind it: refresh refuses it and adding a row stores a
// manual row. Supplied rows are capped at 5,000.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

installWorkerEnv({ DB: createFakeD1(), OUTPUTS: createFakeR2() });
const projects = await import("../app/lib/autoboard-projects.ts");
const { MAX_CSV_CELL_CHARS, MAX_CSV_CHARS, MAX_CSV_ROWS } = await import("../app/lib/autoboard/source.ts");

const HEADER = "Item Name,Unit Type,Room Type,Cost Code,SKU";

test("a CSV becomes a project with no sheet behind it", async () => {
  const csvText = `${HEADER}\nOdin Faucet,Penthouse,Primary Bath,11 45,BR-1\nRain Shower Head,Penthouse,Primary Bath,11 45,BR-2\n`;
  const project = await projects.createCsvProject({ name: "", csvText, fileName: "Finish Schedule.csv" });
  assert.equal(project.name, "Finish Schedule");
  assert.equal(project.sheetId, "");
  assert.equal(project.rows.length, 2);
  await assert.rejects(projects.refreshProject(project.id), /built from a CSV or supplied rows, not a sheet/);
  const added = await projects.addProjectRow(project.id, {
    itemName: "Towel Bar",
    unitType: "Penthouse",
    roomType: "Primary Bath",
  });
  assert.match(added.added.rowId, /^manual-/);
});

test("a CSV inside the parser's limits but too large to store is refused before anything is stored", async () => {
  // Long item names: well under MAX_CSV_CHARS and MAX_CSV_ROWS, well over the
  // stored-project cap once rows and preview are serialised.
  const longName = "Kohler Purist Widespread Bathroom Faucet ".repeat(12).trim();
  assert.ok(longName.length < MAX_CSV_CELL_CHARS);
  const lines = [HEADER];
  for (let index = 0; index < 2_000; index += 1) {
    lines.push(`"${longName} ${index}",Penthouse,Primary Bath,11 45,SKU-${index}`);
  }
  const csvText = `${lines.join("\n")}\n`;
  assert.ok(csvText.length < MAX_CSV_CHARS);
  assert.ok(lines.length - 1 < MAX_CSV_ROWS);

  const before = (await projects.listProjects()).length;
  await assert.rejects(
    projects.createCsvProject({ name: "Huge", csvText }),
    /over the 800 KB a project row can hold/,
  );
  assert.equal((await projects.listProjects()).length, before);
});

test("a CSV whose required columns are not mapped is refused", async () => {
  await assert.rejects(
    projects.createCsvProject({ name: "Unmapped", csvText: "Thing,Where\nFaucet,Bath\n" }),
    /Map the required columns/,
  );
});

test("supplied rows are capped at 5,000", async () => {
  const rows = Array.from({ length: 5_001 }, (_, index) => ({
    itemName: `Item ${index}`,
    unitType: "Penthouse",
    roomType: "Primary Bath",
  }));
  await assert.rejects(projects.createProjectFromRows({ name: "Too many", rows }), /Row import limit is 5,000 rows/);
});
