// Reference photos for a review-board project.
//
// Metadata in D1, bytes in R2. A photo is a CANDIDATE until a person selects it;
// only selected photos become a board's references, which is the whole point of
// the review grid — nothing reaches a render because a scraper thought it looked
// right.
//
// Dimensions are read from the file header (app/lib/autoboard/image-size.ts)
// rather than sharp, which does not exist on the Worker, and the content type is
// sniffed from the same magic bytes rather than trusted from the server's header
// or a client's filename.

import { env } from "cloudflare:workers";
import { readImageSizeFromBytes, sniffImageType } from "./autoboard/image-size.ts";
import {
  assertFetchableUrl,
  extractImageUrls,
  isImageContentType,
  isLowResolution,
} from "./autoboard/photo-sources.ts";
import {
  fetchSheetWithAttachments,
  fetchSmartsheetAttachmentUrl,
  redeemSmartsheetImageUrls,
} from "./autoboard/sheet-write.ts";
import { extractSmartsheetRowImageRefs, type SmartsheetRowImageRef } from "./autoboard/source.ts";
import type { LibraryRow } from "./autoboard/types.ts";
import { fetchPublic, readCapped } from "./guarded-fetch.ts";
import { resolveOpenAIKey } from "./openai-server.ts";
import { findReferenceMatches } from "./reference-matches.ts";

export type PhotoStatus = "candidate" | "selected" | "rejected";

export type ProjectPhoto = {
  id: string;
  projectId: string;
  rowId: string;
  source: "url" | "upload";
  sourceUrl: string | null;
  contentType: string;
  bytes: number;
  width: number;
  height: number;
  sha256: string;
  status: PhotoStatus;
  lowResolution: boolean;
  imageUrl: string;
  createdAt: number;
};

type PhotoRow = {
  id: string;
  project_id: string;
  row_id: string;
  r2_key: string;
  source: "url" | "upload";
  source_url: string | null;
  content_type: string;
  bytes: number;
  width: number;
  height: number;
  sha256: string;
  status: PhotoStatus;
  created_at: number;
};

type RuntimeEnv = { DB?: D1Database; OUTPUTS?: R2Bucket };

function runtime(): RuntimeEnv {
  return env as unknown as RuntimeEnv;
}

export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const PHOTO_TOO_LARGE = `Images must be under ${Math.round(MAX_PHOTO_BYTES / 1024 / 1024)} MB.`;

// A product page can be large; a photo cannot hide past this much HTML, and an
// unbounded read of an untrusted URL is how one request becomes a memory
// problem.
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

let schemaReady: Promise<D1Database> | null = null;

export function ensurePhotoStorage(): Promise<D1Database> {
  schemaReady ??= initPhotoStorage().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

async function initPhotoStorage(): Promise<D1Database> {
  const { DB } = runtime();
  if (!DB) throw new Error("The review board is not configured on this deployment (no D1 binding `DB`).");
  await DB.prepare(`CREATE TABLE IF NOT EXISTS autoboard_photos (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    r2_key TEXT NOT NULL,
    source TEXT NOT NULL,
    source_url TEXT,
    content_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'candidate',
    created_at INTEGER NOT NULL
  )`).run();
  await DB.prepare(
    "CREATE INDEX IF NOT EXISTS autoboard_photos_row ON autoboard_photos (project_id, row_id, created_at)",
  ).run();
  // One copy of a given image per row, however many times it is offered: a
  // product page listing the same hero shot under og:image and twitter:image
  // must not fill the grid with duplicates.
  await DB.prepare(
    "CREATE UNIQUE INDEX IF NOT EXISTS autoboard_photos_dedupe ON autoboard_photos (project_id, row_id, sha256)",
  ).run();
  return DB;
}

function bucket(): R2Bucket {
  const { OUTPUTS } = runtime();
  if (!OUTPUTS) throw new Error("Reference photos need the R2 binding `OUTPUTS`, which is not configured here.");
  return OUTPUTS;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function publicPhoto(row: PhotoRow): ProjectPhoto {
  return {
    id: row.id,
    projectId: row.project_id,
    rowId: row.row_id,
    source: row.source,
    sourceUrl: row.source_url,
    contentType: row.content_type,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    sha256: row.sha256,
    status: row.status,
    lowResolution: isLowResolution(row.width, row.height),
    imageUrl: `/api/autoboard/photos/${encodeURIComponent(row.id)}`,
    createdAt: row.created_at,
  };
}

// Stores bytes that have already been read. Everything that can reject an image
// happens here, in one place, so a URL fetch and a manual upload are held to
// exactly the same standard.
async function storePhoto(input: {
  projectId: string;
  rowId: string;
  bytes: Uint8Array;
  source: "url" | "upload";
  sourceUrl: string | null;
}): Promise<ProjectPhoto> {
  const DB = await ensurePhotoStorage();
  const { bytes } = input;

  if (bytes.length === 0) throw new Error("That image is empty.");
  if (bytes.length > MAX_PHOTO_BYTES) {
    throw new Error(PHOTO_TOO_LARGE);
  }

  const contentType = sniffImageType(bytes);
  if (!contentType) throw new Error("That file is not a JPEG, PNG or WebP image.");

  const size = readImageSizeFromBytes(bytes);
  if (!size) throw new Error("That image's dimensions could not be read, so it may be corrupt.");

  const sha256 = await sha256Hex(bytes);
  const existing = await DB.prepare(
    "SELECT * FROM autoboard_photos WHERE project_id = ? AND row_id = ? AND sha256 = ?",
  )
    .bind(input.projectId, input.rowId, sha256)
    .first<PhotoRow>();
  if (existing) return publicPhoto(existing);

  const id = `photo-${crypto.randomUUID()}`;
  const r2Key = `autoboard/${input.projectId}/${input.rowId}/${id}`;
  await bucket().put(r2Key, bytes as unknown as ArrayBufferView, { httpMetadata: { contentType } });

  const row: PhotoRow = {
    id,
    project_id: input.projectId,
    row_id: input.rowId,
    r2_key: r2Key,
    source: input.source,
    source_url: input.sourceUrl,
    content_type: contentType,
    bytes: bytes.length,
    width: size.width,
    height: size.height,
    sha256,
    status: "candidate",
    created_at: Date.now(),
  };
  await DB.prepare(
    `INSERT INTO autoboard_photos
       (id, project_id, row_id, r2_key, source, source_url, content_type, bytes, width, height, sha256, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.id, row.project_id, row.row_id, row.r2_key, row.source, row.source_url,
      row.content_type, row.bytes, row.width, row.height, row.sha256, row.status, row.created_at,
    )
    .run();
  return publicPhoto(row);
}

// Each hop is validated before it is requested (guarded-fetch.ts); a
// redirect can no longer land somewhere the guard would have refused.
async function fetchGuarded(url: URL, accept: string): Promise<{ response: Response; url: URL }> {
  const fetched = await fetchPublic(url, {
    headers: {
      accept,
      // Some vendor sites serve a bot-blocking page to a default agent. Named
      // honestly rather than impersonating a browser.
      "user-agent": "MaterialCollager/1.0 (+design reference collection)",
    },
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel();
    throw new Error(`${fetched.url.hostname} answered HTTP ${fetched.response.status}.`);
  }
  return fetched;
}

/**
 * What a reference URL actually offers.
 *
 * An image URL resolves to itself. A product page resolves to the images it
 * declares about itself, which is the common case: the sheet's reference column
 * holds pages, not photos.
 */
export async function discoverPhotoUrls(rawUrl: unknown): Promise<{ kind: "image" | "page"; urls: string[] }> {
  const url = assertFetchableUrl(rawUrl);
  const { response, url: landed } = await fetchGuarded(url, "image/*,text/html;q=0.9,*/*;q=0.5");
  const contentType = response.headers.get("content-type");

  if (isImageContentType(contentType)) {
    await response.body?.cancel();
    return { kind: "image", urls: [landed.toString()] };
  }
  const html = new TextDecoder().decode(await readCapped(response, MAX_HTML_BYTES, { tooLarge: "That page is too large to read." }));
  const urls = extractImageUrls(html, landed.toString());
  if (!urls.length) {
    throw new Error(
      `${url.hostname} returned a page with no image to collect. Open it and paste the photo's own URL, or upload the photo.`,
    );
  }
  return { kind: "page", urls };
}

export async function ingestPhotoFromUrl(projectId: string, rowId: string, rawUrl: unknown): Promise<ProjectPhoto> {
  const url = assertFetchableUrl(rawUrl);
  const { response, url: landed } = await fetchGuarded(url, "image/*");
  const bytes = await readCapped(response, MAX_PHOTO_BYTES, { tooLarge: PHOTO_TOO_LARGE });
  return storePhoto({ projectId, rowId, bytes, source: "url", sourceUrl: landed.toString() });
}

const ALLOWED_UPLOAD_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function ingestUploadedPhoto(
  projectId: string,
  rowId: string,
  input: { mimeType?: unknown; dataBase64?: unknown },
): Promise<ProjectPhoto> {
  const mimeType = String(input.mimeType ?? "").toLowerCase();
  if (!ALLOWED_UPLOAD_MIME.has(mimeType)) throw new Error("Images must be JPEG, PNG or WebP.");
  const data = String(input.dataBase64 ?? "");
  if (!data) throw new Error("No image data received.");
  // Checked on the encoded length, before atob allocates the decoded copy:
  // base64 carries 3 bytes in every 4 characters.
  if (Math.floor((data.length * 3) / 4) > MAX_PHOTO_BYTES) throw new Error(PHOTO_TOO_LARGE);
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    throw new Error("The uploaded image was not valid base64.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // The declared mime type is checked above only to reject obvious junk early;
  // what is stored is what the bytes say they are.
  return storePhoto({ projectId, rowId, bytes, source: "upload", sourceUrl: null });
}

export async function listProjectPhotos(projectId: string): Promise<ProjectPhoto[]> {
  const DB = await ensurePhotoStorage();
  const result = await DB.prepare(
    "SELECT * FROM autoboard_photos WHERE project_id = ? ORDER BY row_id, created_at",
  )
    .bind(projectId)
    .all<PhotoRow>();
  return result.results.map(publicPhoto);
}

/**
 * The selected photo for every row that has one, as the synchronous lookup
 * buildBoards requires.
 *
 * This is the edge half of the injected-resolver contract: buildBoards consumes
 * the returned array immediately and has no await anywhere, so the async work
 * happens here, once, and the resolver it produces is a plain Map read. The
 * values are photo API urls, not filesystem paths.
 */
export async function selectedImagesByRow(projectId: string): Promise<Map<string, string[]>> {
  const DB = await ensurePhotoStorage();
  const result = await DB.prepare(
    "SELECT * FROM autoboard_photos WHERE project_id = ? AND status = 'selected' ORDER BY row_id, created_at",
  )
    .bind(projectId)
    .all<PhotoRow>();
  const byRow = new Map<string, string[]>();
  for (const row of result.results) {
    const list = byRow.get(row.row_id) ?? [];
    list.push(publicPhoto(row).imageUrl);
    byRow.set(row.row_id, list);
  }
  return byRow;
}

const STATUSES = new Set<PhotoStatus>(["candidate", "selected", "rejected"]);

export async function setPhotoStatus(photoId: string, status: unknown): Promise<ProjectPhoto | null> {
  if (!STATUSES.has(status as PhotoStatus)) {
    throw new Error('A photo is "candidate", "selected" or "rejected".');
  }
  const DB = await ensurePhotoStorage();
  await DB.prepare("UPDATE autoboard_photos SET status = ? WHERE id = ?").bind(status, photoId).run();
  const row = await DB.prepare("SELECT * FROM autoboard_photos WHERE id = ?").bind(photoId).first<PhotoRow>();
  return row ? publicPhoto(row) : null;
}

export async function getPhotoObject(photoId: string) {
  const DB = await ensurePhotoStorage();
  const row = await DB.prepare("SELECT r2_key, content_type FROM autoboard_photos WHERE id = ?")
    .bind(photoId)
    .first<{ r2_key: string; content_type: string }>();
  if (!row) return null;
  const object = await bucket().get(row.r2_key);
  return object ? { object, contentType: row.content_type } : null;
}

// For a duplicated board: each source row's photos, status included, copied
// onto its clone. The records are copied, not the bytes, so the clone points
// at the same R2 object; deletePhoto and deleteProjectPhotos account for that.
export async function cloneRowPhotos(
  projectId: string,
  rowIdPairs: { fromRowId: string; toRowId: string }[],
): Promise<number> {
  if (!rowIdPairs.length) return 0;
  const DB = await ensurePhotoStorage();
  const sourceIds = [...new Set(rowIdPairs.map((pair) => pair.fromRowId))];
  const placeholders = sourceIds.map(() => "?").join(", ");
  const existing = await DB.prepare(
    `SELECT * FROM autoboard_photos WHERE project_id = ? AND row_id IN (${placeholders}) ORDER BY created_at`,
  )
    .bind(projectId, ...sourceIds)
    .all<PhotoRow>();

  if (!existing.results.length) return 0;
  const bySource = new Map<string, PhotoRow[]>();
  for (const photo of existing.results) {
    if (!bySource.has(photo.row_id)) bySource.set(photo.row_id, []);
    bySource.get(photo.row_id)!.push(photo);
  }

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  let offset = 0;
  for (const { fromRowId, toRowId } of rowIdPairs) {
    for (const src of bySource.get(fromRowId) ?? []) {
      const id = `photo-${crypto.randomUUID()}`;
      offset += 1;
      statements.push(
        DB.prepare(
          `INSERT OR IGNORE INTO autoboard_photos
             (id, project_id, row_id, r2_key, source, source_url, content_type, bytes, width, height, sha256, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          id,
          projectId,
          toRowId,
          src.r2_key,
          src.source,
          src.source_url,
          src.content_type,
          src.bytes,
          src.width,
          src.height,
          src.sha256,
          src.status,
          now + offset,
        ),
      );
    }
  }
  if (statements.length) await DB.batch(statements);
  return statements.length;
}


// Duplicated boards share an R2 object across the cloned photo records
// (cloneRowPhotos copies the record, not the bytes), so an object is deleted
// only when no other record anywhere still references it.
async function r2KeyStillReferenced(DB: D1Database, r2Key: string, photoId: string): Promise<boolean> {
  const other = await DB.prepare("SELECT id FROM autoboard_photos WHERE r2_key = ? AND id != ? LIMIT 1")
    .bind(r2Key, photoId)
    .first<{ id: string }>();
  return Boolean(other);
}

export async function deletePhoto(photoId: string): Promise<boolean> {
  const DB = await ensurePhotoStorage();
  const row = await DB.prepare("SELECT r2_key FROM autoboard_photos WHERE id = ?")
    .bind(photoId)
    .first<{ r2_key: string }>();
  if (!row) return false;
  // R2 first: a delete that fails here must not leave a D1 row pointing at an
  // object nobody can reach, and an orphaned object is the cheaper mistake.
  if (!(await r2KeyStillReferenced(DB, row.r2_key, photoId))) await bucket().delete(row.r2_key);
  await DB.prepare("DELETE FROM autoboard_photos WHERE id = ?").bind(photoId).run();
  return true;
}

// Returns how many photo records the project had, as before. Only the objects
// no other project's records reference are deleted: clones are made within a
// project today, but a shared object must survive whoever else holds it.
export async function deleteProjectPhotos(projectId: string): Promise<number> {
  const DB = await ensurePhotoStorage();
  const result = await DB.prepare("SELECT id, r2_key FROM autoboard_photos WHERE project_id = ?")
    .bind(projectId)
    .all<{ id: string; r2_key: string }>();
  const keys = await DB.prepare(
    `SELECT DISTINCT r2_key FROM autoboard_photos AS mine
      WHERE mine.project_id = ?
        AND NOT EXISTS (SELECT 1 FROM autoboard_photos AS other WHERE other.r2_key = mine.r2_key AND other.project_id != ?)`,
  )
    .bind(projectId, projectId)
    .all<{ r2_key: string }>();
  for (const row of keys.results) await bucket().delete(row.r2_key);
  await DB.prepare("DELETE FROM autoboard_photos WHERE project_id = ?").bind(projectId).run();
  return result.results.length;
}

function bestCandidate(rows: PhotoRow[]): PhotoRow | undefined {
  return rows
    .filter((row) => row.status === "candidate")
    .sort((a, b) => {
      const aHiRes = isLowResolution(a.width, a.height) ? 0 : 1;
      const bHiRes = isLowResolution(b.width, b.height) ? 0 : 1;
      if (bHiRes !== aHiRes) return bHiRes - aHiRes;
      const areaDiff = b.width * b.height - a.width * a.height;
      if (areaDiff !== 0) return areaDiff;
      return a.created_at - b.created_at;
    })[0];
}

/**
 * Selects the row's best candidate photo, but only for a row that has no
 * selected photo: an existing selection is a person's choice and is never
 * replaced, and a rejected photo is never a candidate. Higher resolution
 * wins, then the larger image, then the earlier one.
 *
 * The write is one conditional UPDATE, so a person selecting a photo while an
 * autofill runs keeps theirs: the UPDATE matches nothing once a selection
 * exists. `selectedNow` says whether THIS call made the selection.
 */
export async function selectBestPhotoForRow(
  projectId: string,
  rowId: string,
): Promise<{ photo: ProjectPhoto | null; selectedNow: boolean }> {
  const DB = await ensurePhotoStorage();
  const result = await DB.prepare(
    "SELECT * FROM autoboard_photos WHERE project_id = ? AND row_id = ? ORDER BY created_at",
  )
    .bind(projectId, rowId)
    .all<PhotoRow>();
  const existingSelected = result.results.find((row) => row.status === "selected");
  if (existingSelected) return { photo: publicPhoto(existingSelected), selectedNow: false };

  const best = bestCandidate(result.results);
  if (!best) return { photo: null, selectedNow: false };

  const update = await DB.prepare(
    `UPDATE autoboard_photos SET status = 'selected'
      WHERE id = ? AND status = 'candidate'
        AND NOT EXISTS (
          SELECT 1 FROM autoboard_photos WHERE project_id = ? AND row_id = ? AND status = 'selected'
        )`,
  )
    .bind(best.id, projectId, rowId)
    .run();
  if (Number(update.meta?.changes ?? 0) > 0) {
    return { photo: publicPhoto({ ...best, status: "selected" }), selectedNow: true };
  }
  const now = await DB.prepare(
    "SELECT * FROM autoboard_photos WHERE project_id = ? AND row_id = ? AND status = 'selected' ORDER BY created_at LIMIT 1",
  )
    .bind(projectId, rowId)
    .first<PhotoRow>();
  return { photo: now ? publicPhoto(now) : null, selectedNow: false };
}

// An ingest is only progress if what it stored can be used: storePhoto hands
// back the existing record for bytes it has seen before, and that record may
// be one a person rejected.
async function ingestUsable(projectId: string, rowId: string, url: string): Promise<boolean> {
  const photo = await ingestPhotoFromUrl(projectId, rowId, url);
  return photo.status !== "rejected";
}

/**
 * How many rows one sync call works through. A Worker invocation has a fixed
 * subrequest budget (1,000), so a sheet of a few hundred rows is synced over
 * several calls rather than one that runs out part-way.
 *
 * The worst case for one call, every source on every row failing slowly:
 * - 2 Smartsheet requests: the sheet read, and one /2.0/imageurls POST for at
 *   most ROWS × SOURCES_PER_TIER = 20 image ids.
 * - Per row, at most 6 guarded downloads (2 signed cell-image URLs, 2 direct
 *   links, 2 attachments), each up to 1 + MAX_REDIRECTS = 6 hops, plus 2
 *   attachment lookups: 6 × 6 + 2 = 38 requests.
 * - Per row, at most 11 D1/R2 calls: a dedupe SELECT for each of up to 5
 *   downloads that turn out to be a photo a person rejected; SELECT, R2 put
 *   and INSERT for the photo that lands; SELECT, UPDATE and re-SELECT to
 *   select it. Plus about 10 for the whole call (schema, project and
 *   selection reads, the token).
 * At 10 rows that is 2 + 10 × 38 + 10 × 11 + 10 ≈ 502, about half the
 * budget; at 20 it was ≈ 992, at the limit. A typical row costs 1–2 requests.
 */
export const SMARTSHEET_SYNC_ROWS_PER_CALL = 10;
const SMARTSHEET_DOWNLOAD_CONCURRENCY = 4;
const SOURCES_PER_TIER = 2;

export type SmartsheetPhotoSyncResult = {
  /** Rows this call looked at, including ones with nothing to fetch. */
  checkedRows: number;
  /** Rows that gained at least one usable photo. */
  syncedRows: number;
  /** Rows this call selected a photo for (autoSelect only). */
  selectedRows: number;
  ingestedPhotos: number;
  /**
   * Rows not reached yet, in order. Empty when the sync is done. The caller
   * passes this back as the next call's target rows until it comes back
   * empty; a row that was attempted and failed is not in it, so the loop ends.
   */
  remainingRowIds: string[];
};

/**
 * Pulls embedded Smartsheet cell images (`cell.image.id` via `/2.0/imageurls`),
 * direct `Image` column URLs, and row image attachments for a project's rows.
 *
 * The token is used only for Smartsheet's own API (sheet-write.ts). The
 * download URLs Smartsheet returns, like any URL in a cell, are fetched through
 * the SSRF guard with no credentials at all.
 *
 * `projectRowIds` is every row the project has; `targetRowIds`, when given, is
 * the cursor from a previous call (its `remainingRowIds`) or a person's choice
 * of rows, and is narrowed to the project's rows. Rows that already have a
 * selected photo are skipped and cost nothing.
 */
export async function syncSmartsheetPhotosForProject({
  projectId,
  sheetId,
  token,
  projectRowIds,
  targetRowIds,
  autoSelect = true,
  fetchImpl,
}: {
  projectId: string;
  sheetId: string;
  token: string;
  projectRowIds: string[];
  targetRowIds?: string[];
  autoSelect?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SmartsheetPhotoSyncResult> {
  const empty: SmartsheetPhotoSyncResult = {
    checkedRows: 0,
    syncedRows: 0,
    selectedRows: 0,
    ingestedPhotos: 0,
    remainingRowIds: [],
  };
  if (!sheetId.trim()) return empty;
  const known = new Set(projectRowIds);
  const queue = [
    ...new Set((targetRowIds ?? projectRowIds).map((id) => String(id).trim()).filter((id) => known.has(id))),
  ];
  if (!queue.length) return empty;

  const alreadySelected = await selectedImagesByRow(projectId);
  const sheet = await fetchSheetWithAttachments({ token, sheetId, ...(fetchImpl ? { fetchImpl } : {}) });
  const refsByRow = new Map(extractSmartsheetRowImageRefs(sheet, queue).map((entry) => [entry.rowId, entry]));

  // Walk the queue until this call's share of real work is found; rows with
  // nothing to fetch are consumed on the way at no cost.
  const work: SmartsheetRowImageRef[] = [];
  let consumed = 0;
  while (consumed < queue.length && work.length < SMARTSHEET_SYNC_ROWS_PER_CALL) {
    const rowId = queue[consumed];
    consumed += 1;
    const refs = refsByRow.get(rowId);
    if (!refs || alreadySelected.get(rowId)?.length) continue;
    work.push(refs);
  }
  const remainingRowIds = queue.slice(consumed);
  if (!work.length) return { ...empty, checkedRows: consumed, remainingRowIds };

  // At most SOURCES_PER_TIER ids per row, so one call redeems at most
  // SMARTSHEET_SYNC_ROWS_PER_CALL * SOURCES_PER_TIER ids: a single POST.
  const cellImageIds = work.flatMap((entry) => entry.cellImageIds.slice(0, SOURCES_PER_TIER));
  let signedByImageId = new Map<string, string>();
  if (cellImageIds.length) {
    try {
      signedByImageId = await redeemSmartsheetImageUrls({ token, imageIds: cellImageIds, ...(fetchImpl ? { fetchImpl } : {}) });
    } catch {
      // The other two tiers can still find a photo for these rows.
    }
  }

  let syncedRows = 0;
  let selectedRows = 0;
  let ingestedPhotos = 0;
  let cursor = 0;

  const syncRow = async (entry: SmartsheetRowImageRef) => {
    let found = false;
    // 1. Embedded Smartsheet cell images (highest fidelity: pasted directly in Image cell)
    for (const imageId of entry.cellImageIds.slice(0, SOURCES_PER_TIER)) {
      const signedUrl = signedByImageId.get(imageId);
      if (!signedUrl) continue;
      try {
        if (await ingestUsable(projectId, entry.rowId, signedUrl)) {
          found = true;
          break;
        }
      } catch {
        // Try next image source for this row.
      }
    }
    // 2. Direct https:// URLs in an Image column
    if (!found) {
      for (const directUrl of entry.directUrls.slice(0, SOURCES_PER_TIER)) {
        try {
          if (await ingestUsable(projectId, entry.rowId, directUrl)) {
            found = true;
            break;
          }
        } catch {
          // Continue to attachments if direct URL failed.
        }
      }
    }
    // 3. Row-level image file attachments
    if (!found) {
      for (const attachmentId of entry.attachmentIds.slice(0, SOURCES_PER_TIER)) {
        try {
          const attachmentUrl = await fetchSmartsheetAttachmentUrl({
            token,
            sheetId,
            attachmentId,
            ...(fetchImpl ? { fetchImpl } : {}),
          });
          if (!attachmentUrl) continue;
          if (await ingestUsable(projectId, entry.rowId, attachmentUrl)) {
            found = true;
            break;
          }
        } catch {
          // Skip unreadable attachment.
        }
      }
    }
    if (!found) return;
    syncedRows += 1;
    ingestedPhotos += 1;
    if (autoSelect) {
      const { selectedNow } = await selectBestPhotoForRow(projectId, entry.rowId);
      if (selectedNow) selectedRows += 1;
    }
  };

  const workers = Array.from({ length: Math.min(SMARTSHEET_DOWNLOAD_CONCURRENCY, work.length) }, async () => {
    while (cursor < work.length) {
      const entry = work[cursor];
      cursor += 1;
      await syncRow(entry);
    }
  });
  await Promise.all(workers);

  return { checkedRows: consumed, syncedRows, selectedRows, ingestedPhotos, remainingRowIds };
}

// A reference cell as a URL worth fetching. An http:// link is retried as
// https:// (the guard refuses plain http), and the rewritten URL still goes
// through assertFetchableUrl in discoverPhotoUrls like any other; a PDF spec
// sheet is not a photo.
export function normalizeCandidateReferenceUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/\.pdf(?:$|[?#])/i.test(trimmed)) return "";
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, "https://");
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  return "";
}

export type RowAutofillResult = {
  status: "already_selected" | "selected_existing" | "autofilled" | "candidates_added" | "none_found";
  sourceUsed: "existing" | "reference_url" | "web_search" | null;
  photo: ProjectPhoto | null;
  ingestedCount: number;
  /** True only when a paid OpenAI web-search request was sent for this row. */
  webSearchIssued: boolean;
  /** Why the reference link gave no photo, when it was tried and failed. */
  referenceError: string | null;
  /** Why web search gave no photo, when it was asked for and failed. */
  webSearchError: string | null;
};

const MISSING_KEY_FOR_SEARCH =
  "Web search needs an OpenAI API key, and none is configured on this deployment.";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Photo autofill for a single row, after the Smartsheet sync:
 * 1. A row that already has a selected photo is left alone. With `autoSelect`,
 *    an existing candidate is promoted.
 * 2. The row's own reference link: the image itself, or the OpenGraph /
 *    JSON-LD / direct images of the product page it points at.
 * 3. Only when `useWebSearch` is exactly true: a PAID OpenAI web search for
 *    the item name and SKU (reference-matches.ts). Off by default; nothing
 *    else in the app turns it on.
 */
export async function autofillProjectRowPhoto({
  projectId,
  row,
  role,
  autoSelect = true,
  useWebSearch = false,
  apiKey,
}: {
  projectId: string;
  row: LibraryRow;
  role?: string;
  autoSelect?: boolean;
  useWebSearch?: boolean;
  apiKey?: string;
}): Promise<RowAutofillResult> {
  const DB = await ensurePhotoStorage();
  const existing = await DB.prepare(
    "SELECT * FROM autoboard_photos WHERE project_id = ? AND row_id = ? ORDER BY created_at",
  )
    .bind(projectId, row.rowId)
    .all<PhotoRow>();
  const base = { webSearchIssued: false, referenceError: null, webSearchError: null };

  const selectedAlready = existing.results.find((entry) => entry.status === "selected");
  if (selectedAlready) {
    return { ...base, status: "already_selected", sourceUsed: "existing", photo: publicPhoto(selectedAlready), ingestedCount: 0 };
  }

  if (autoSelect && existing.results.some((entry) => entry.status === "candidate")) {
    const { photo, selectedNow } = await selectBestPhotoForRow(projectId, row.rowId);
    if (photo) {
      return { ...base, status: selectedNow ? "selected_existing" : "already_selected", sourceUsed: "existing", photo, ingestedCount: 0 };
    }
  }

  let ingestedCount = 0;
  let sourceUsed: "reference_url" | "web_search" | null = null;
  let referenceError: string | null = null;
  let webSearchError: string | null = null;
  let webSearchIssued = false;

  // Tier 2: the row's own reference / product URL.
  const referenceUrl = normalizeCandidateReferenceUrl(row.reference ?? "");
  if (referenceUrl) {
    try {
      const discovered = await discoverPhotoUrls(referenceUrl);
      const targets = discovered.kind === "image" ? discovered.urls.slice(0, 1) : discovered.urls.slice(0, 2);
      let count = 0;
      let firstError: string | null = null;
      for (const candidateUrl of targets) {
        try {
          if (await ingestUsable(projectId, row.rowId, candidateUrl)) count += 1;
        } catch (error) {
          firstError ??= errorText(error);
        }
      }
      if (count > 0) {
        ingestedCount += count;
        sourceUsed = "reference_url";
      } else {
        referenceError = firstError ?? "The reference link gave no usable photo.";
      }
    } catch (error) {
      referenceError = errorText(error);
    }
  }

  // Tier 3: paid web search, only when asked for in so many words.
  if (ingestedCount === 0 && useWebSearch === true) {
    const query = [row.itemName.trim(), row.sku.trim()].filter(Boolean).join(" ");
    let key: string | null = null;
    if (!query) {
      webSearchError = "This row has no item name or SKU to search for.";
    } else {
      try {
        key = resolveOpenAIKey(apiKey);
      } catch {
        webSearchError = MISSING_KEY_FOR_SEARCH;
      }
    }
    if (query && key) {
      // From here the request is on its way to OpenAI and may be billed,
      // whatever happens next.
      webSearchIssued = true;
      try {
        const matches = await findReferenceMatches({ query, itemType: role || undefined, apiKey: key });
        const urls = matches.map((candidate) => candidate.imageUrl.trim()).filter((url) => /^https:\/\//i.test(url));
        let count = 0;
        for (const imageUrl of urls.slice(0, 2)) {
          try {
            if (await ingestUsable(projectId, row.rowId, imageUrl)) count += 1;
          } catch (error) {
            webSearchError ??= errorText(error);
          }
        }
        if (count > 0) {
          ingestedCount += count;
          sourceUsed = "web_search";
          webSearchError = null;
        } else {
          webSearchError ??= "Web search found no usable product photo for this item.";
        }
      } catch (error) {
        webSearchError = errorText(error);
      }
    }
  }

  const result = { webSearchIssued, referenceError, webSearchError, sourceUsed, ingestedCount };
  if (ingestedCount > 0 && autoSelect) {
    const { photo, selectedNow } = await selectBestPhotoForRow(projectId, row.rowId);
    return { ...result, status: selectedNow ? "autofilled" : "candidates_added", photo: selectedNow ? photo : null };
  }
  return { ...result, status: ingestedCount > 0 ? "candidates_added" : "none_found", photo: null };
}
