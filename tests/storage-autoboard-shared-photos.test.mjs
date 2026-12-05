// Duplicating a board copies its rows' photo RECORDS, not the bytes
// (cloneRowPhotos), so several records can point at one R2 object. An object
// is deleted only when no record anywhere still references it — whichever
// record goes first — and deleting a project leaves an object another project
// still references.

import assert from "node:assert/strict";
import test from "node:test";
import { createFakeD1, createFakeR2, installWorkerEnv } from "./helpers/fake-worker-env.mjs";

const DB = createFakeD1();
const OUTPUTS = createFakeR2();
installWorkerEnv({ DB, OUTPUTS });
const photos = await import("../app/lib/autoboard-photos.ts");
const projects = await import("../app/lib/autoboard-projects.ts");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mNk+M9QDwAChAGAgApp1AAAAABJRU5ErkJggg==";

async function photoAndClone(projectId) {
  const original = await photos.ingestUploadedPhoto(projectId, "row-src", { mimeType: "image/png", dataBase64: TINY_PNG_BASE64 });
  assert.equal(await photos.cloneRowPhotos(projectId, [{ fromRowId: "row-src", toRowId: "row-copy" }]), 1);
  const listed = await photos.listProjectPhotos(projectId);
  const clone = listed.find((photo) => photo.rowId === "row-copy");
  assert.ok(clone);
  const { r2_key: key } = await DB.prepare("SELECT r2_key FROM autoboard_photos WHERE id = ?").bind(original.id).first();
  const { r2_key: cloneKey } = await DB.prepare("SELECT r2_key FROM autoboard_photos WHERE id = ?").bind(clone.id).first();
  assert.equal(cloneKey, key, "the clone shares the object");
  return { original, clone, key };
}

test("deleting the clone first keeps the object for the original, then the original removes it", async () => {
  const { original, clone, key } = await photoAndClone("p-clone-first");
  assert.equal(await photos.deletePhoto(clone.id), true);
  assert.equal(OUTPUTS.objects.has(key), true);
  assert.ok(await photos.getPhotoObject(original.id));
  assert.equal(await photos.deletePhoto(original.id), true);
  assert.equal(OUTPUTS.objects.has(key), false);
});

test("deleting the original first keeps the object for the clone, then the clone removes it", async () => {
  const { original, clone, key } = await photoAndClone("p-original-first");
  assert.equal(await photos.deletePhoto(original.id), true);
  assert.equal(OUTPUTS.objects.has(key), true);
  assert.ok(await photos.getPhotoObject(clone.id));
  assert.equal(await photos.deletePhoto(clone.id), true);
  assert.equal(OUTPUTS.objects.has(key), false);
});

test("deleting a project's photos returns its record count and keeps objects another project references", async () => {
  const { key } = await photoAndClone("p-mine");
  const own = await photos.ingestUploadedPhoto("p-mine", "row-own", {
    mimeType: "image/png",
    // Different bytes, so a different object of this project's own.
    dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  });
  const { r2_key: ownKey } = await DB.prepare("SELECT r2_key FROM autoboard_photos WHERE id = ?").bind(own.id).first();
  // Another project's record pointing at the shared object.
  await DB.prepare(
    `INSERT INTO autoboard_photos
       (id, project_id, row_id, r2_key, source, source_url, content_type, bytes, width, height, sha256, status, created_at)
     VALUES ('photo-elsewhere', 'p-other', 'row-x', ?, 'upload', NULL, 'image/png', 1, 2, 2, 'sha-x', 'selected', 1)`,
  ).bind(key).run();

  assert.equal(await photos.deleteProjectPhotos("p-mine"), 3, "the original, its clone and the project's own photo");
  assert.equal(OUTPUTS.objects.has(key), true, "still referenced by p-other");
  assert.equal(OUTPUTS.objects.has(ownKey), false, "referenced by nobody else");
  assert.deepEqual(await photos.listProjectPhotos("p-mine"), []);
  assert.ok(await photos.getPhotoObject("photo-elsewhere"));

  assert.equal(await photos.deleteProjectPhotos("p-other"), 1);
  assert.equal(OUTPUTS.objects.has(key), false, "the last reference took the object with it");
});

test("deleting a project whose board was duplicated removes every object it alone held", async () => {
  const project = await projects.createBlankProject({ name: "Duplicated" });
  for (const itemName of ["Odin Faucet", "Rain Shower Head"]) {
    const added = await projects.addProjectRow(project.id, {
      itemName,
      unitType: "Penthouse",
      roomType: "Primary Bath",
      costCode: "11 45",
    });
    const photo = await photos.ingestUploadedPhoto(project.id, added.added.rowId, {
      mimeType: "image/png",
      dataBase64: TINY_PNG_BASE64,
    });
    await photos.setPhotoStatus(photo.id, "selected");
  }
  const board = (await projects.getProject(project.id)).preview.boards.find(
    (entry) => entry.collageType === "bathroom_fixture_collage",
  );
  await projects.duplicateProjectBoard(project.id, board.id);
  const records = await photos.listProjectPhotos(project.id);
  assert.equal(records.length, 4, "two photos and their two clones");
  const { results } = await DB.prepare("SELECT DISTINCT r2_key FROM autoboard_photos WHERE project_id = ?").bind(project.id).all();
  assert.equal(results.length, 2, "two objects between four records");

  assert.equal(await projects.deleteProject(project.id), true);
  for (const { r2_key: key } of results) assert.equal(OUTPUTS.objects.has(key), false);
  assert.deepEqual(await photos.listProjectPhotos(project.id), []);
});
