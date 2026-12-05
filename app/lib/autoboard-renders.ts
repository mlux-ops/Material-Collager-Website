// Renders of a review-board board: the draft / confirm / final chain.
//
// The request goes through the app's OWN /api/generate handler rather than
// calling OpenAI here. That route already holds every rule that matters —
// payload validation, the final-quality floor, reference counting, usage and
// cost accounting, the diagnostics the CLI relies on — and a second path to the
// image API would be a second place for those to drift.
//
// It is called IN-PROCESS, as a function, never fetched over HTTP. A Worker
// cannot fetch its own hostname (Cloudflare's loop protection answers error
// 1042), and even if it could, that request would arrive at the Access gate
// with no JWT. Miniflare allows the self-fetch, which is exactly how a design
// that only works locally gets shipped. The handler is injected so the chain
// stays testable without spending on a render.
//
// Every render records the two hashes it was made under, so the board can say
// whether it is still current instead of guessing.
//
// A render is recorded BEFORE it is paid for. The row goes in as `pending`
// with its id and R2 key fixed, then the image API is called, then the image
// is stored and the row becomes a `candidate`. A render that fails after the
// request may have reached the image API stays as `failed`: it may have been
// billed, and a record of a paid failure is worth more than a tidy list. Only
// a failure the generate route proves happened before any request left (see
// neverReachedImageApi) removes the row. A row left `pending` is either still
// in flight or its Worker died mid-render. No status but candidate, picked and
// approved has an image.
//
// A dead render's row would stay `pending` for ever, so a `pending` row older
// than PENDING_RENDER_STALE_MS is PRESENTED as `failed`, with no image, by
// publicRender. Nothing writes that: the row in D1 stays `pending`. The
// landing UPDATE below only matches a `pending` row, so if `failed` were
// stored, a paid image that came back late would match nothing and be deleted
// from R2. Derived on read, a late image still lands as a `candidate`. The
// cutoff is three times one image-edit attempt's wall-clock ceiling
// (IMAGE_EDIT_TIMEOUT_MS): the generate route makes exactly one attempt per
// render and this path never sends `timeoutMs`, so a live render cannot stay
// `pending` much past one ceiling. deleteSettledRender, which the DELETE
// route uses, refuses a `pending` row younger than the cutoff, so a render
// still in flight cannot have its record removed from under it.

import { env } from "cloudflare:workers";
import { DEFAULT_VARIANTS, boardPayload, type Variant } from "./autoboard/variants.ts";
import { boardForRender, renderOptionsHash, resolveRenderOptions, selectionHash } from "./autoboard/render-options.ts";
import { decodeGeneratedImage } from "./generated-image.ts";
import type { Board } from "./autoboard/types.ts";
import { getPhotoObject } from "./autoboard-photos.ts";
import { IMAGE_EDIT_TIMEOUT_MS } from "./image-edit.ts";

export type RenderKind = "draft" | "confirm" | "final";
export type RenderStatus = "candidate" | "picked" | "approved" | "pending" | "failed";

export type BoardRender = {
  id: string;
  projectId: string;
  boardId: string;
  kind: RenderKind;
  variant: string;
  status: RenderStatus;
  /** False for a pending or failed render: there is no image to show or use. */
  hasImage: boolean;
  selectionHash: string;
  renderOptionsHash: string;
  quality: string;
  background: string;
  costUsd: number | null;
  imageUrl: string;
  createdAt: number;
};

type RenderRow = {
  id: string;
  project_id: string;
  board_id: string;
  kind: RenderKind;
  variant: string;
  status: RenderStatus;
  r2_key: string;
  selection_hash: string;
  render_options_hash: string;
  quality: string;
  background: string;
  cost_usd: number | null;
  created_at: number;
};

type RuntimeEnv = { DB?: D1Database; OUTPUTS?: R2Bucket };

function runtime(): RuntimeEnv {
  return env as unknown as RuntimeEnv;
}

function bucket(): R2Bucket {
  const { OUTPUTS } = runtime();
  if (!OUTPUTS) throw new Error("Renders need the R2 binding `OUTPUTS`, which is not configured here.");
  return OUTPUTS;
}

let schemaReady: Promise<D1Database> | null = null;

export function ensureRenderStorage(): Promise<D1Database> {
  schemaReady ??= initRenderStorage().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

async function initRenderStorage(): Promise<D1Database> {
  const { DB } = runtime();
  if (!DB) throw new Error("The review board is not configured on this deployment (no D1 binding `DB`).");
  await DB.prepare(`CREATE TABLE IF NOT EXISTS autoboard_renders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    board_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    variant TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'candidate',
    r2_key TEXT NOT NULL,
    selection_hash TEXT NOT NULL,
    render_options_hash TEXT NOT NULL,
    quality TEXT NOT NULL,
    background TEXT NOT NULL,
    cost_usd REAL,
    created_at INTEGER NOT NULL
  )`).run();
  await DB.prepare(
    "CREATE INDEX IF NOT EXISTS autoboard_renders_board ON autoboard_renders (project_id, board_id, created_at)",
  ).run();
  return DB;
}

// The statuses a render with a stored image can have. Kept as SQL too, for
// the queries that must only ever see such rows.
const IMAGE_STATUSES = new Set<RenderStatus>(["candidate", "picked", "approved"]);
const IMAGE_STATUS_SQL = "status IN ('candidate', 'picked', 'approved')";

function hasImage(status: RenderStatus): boolean {
  return IMAGE_STATUSES.has(status);
}

/**
 * How long a render may stay `pending` before it is presented as `failed`:
 * three times one upstream attempt's wall-clock ceiling. See the header.
 */
export const PENDING_RENDER_STALE_MS = 3 * IMAGE_EDIT_TIMEOUT_MS;

// The one place the cutoff is applied, so a row presented as `failed` can
// always be deleted and one presented as `pending` never can. Stale means MORE
// than the cutoff old: a row exactly at it is still pending.
function isStalePending(row: { status: RenderStatus; created_at: number }, now: number): boolean {
  return row.status === "pending" && now - row.created_at > PENDING_RENDER_STALE_MS;
}

/**
 * `now` is the clock a `pending` row's age is judged against. Pass it
 * explicitly when mapping a list (one `now` per listing): `rows.map(publicRender)`
 * would hand the array index in as the clock.
 */
export function publicRender(row: RenderRow, now: number = Date.now()): BoardRender {
  const status: RenderStatus = isStalePending(row, now) ? "failed" : row.status;
  return {
    id: row.id,
    projectId: row.project_id,
    boardId: row.board_id,
    kind: row.kind,
    variant: row.variant,
    status,
    hasImage: hasImage(status),
    selectionHash: row.selection_hash,
    renderOptionsHash: row.render_options_hash,
    quality: row.quality,
    background: row.background,
    costUsd: row.cost_usd,
    imageUrl: `/api/autoboard/renders/${encodeURIComponent(row.id)}/image`,
    createdAt: row.created_at,
  };
}

// A board item's images are /api/autoboard/photos/<id> urls, so the stored
// object is one id lookup away. Anything else is a bug in how the board was
// built, not something to paper over with a placeholder.
function photoIdFromUrl(url: string): string {
  const id = url.split("/").pop() ?? "";
  if (!id) throw new Error(`Reference "${url}" is not a stored photo url.`);
  return decodeURIComponent(id);
}

export type RenderDeps = {
  /**
   * The /api/generate route's POST handler, called in-process. Injected (rather
   * than imported here) so a test can hand in a stub and so this module never
   * has to know the route's file path.
   */
  generate: (request: Request) => Promise<Response>;
  /**
   * Origin of the incoming request. Used ONLY to give the constructed Request a
   * well-formed absolute URL, which the handler parses for query params. No
   * network request is made to it.
   */
  origin: string;
  /**
   * The incoming request's signal; once dispatched, the generate route passes
   * it on to the image API, and aborting can never un-bill a request OpenAI
   * already accepted. In principle this stops a render the reviewer has
   * already abandoned before anything is read or paid for -- but an incoming
   * request's `signal` only fires on a client disconnect when workerd's
   * `enable_request_signal` compatibility flag is on, and wrangler.jsonc does
   * not set it (see CLAUDE.md Gotchas). So today this fires for an injected
   * signal (the tests abort their own AbortController), not a real abandoned
   * request in production.
   */
  signal?: AbortSignal;
};

const RENDER_KINDS = new Set<RenderKind>(["draft", "confirm", "final"]);

export function isRenderKind(value: unknown): value is RenderKind {
  return RENDER_KINDS.has(value as RenderKind);
}

// The render a confirm or final takes its layout from: one the reviewer named,
// else the stage's approved, else its picked, else its only render. Only a
// render that holds an image can be a source; a pending or failed one has
// nothing to lock a layout to, so it is never chosen, not even as the sole row.
async function resolveLayoutSourceRender(
  DB: D1Database,
  projectId: string,
  boardId: string,
  kind: "confirm" | "final",
  sourceRenderId?: string,
): Promise<RenderRow> {
  if (sourceRenderId) {
    const explicit = await DB.prepare(
      `SELECT * FROM autoboard_renders WHERE id = ? AND project_id = ? AND board_id = ? AND ${IMAGE_STATUS_SQL}`,
    )
      .bind(sourceRenderId, projectId, boardId)
      .first<RenderRow>();
    if (!explicit) throw new Error("The selected layout-reference render is not in this board, or has no image.");
    return explicit;
  }

  const allForBoard = (
    await DB.prepare(
      `SELECT * FROM autoboard_renders WHERE project_id = ? AND board_id = ? AND ${IMAGE_STATUS_SQL} ORDER BY created_at DESC`,
    )
      .bind(projectId, boardId)
      .all<RenderRow>()
  ).results;

  const pickBest = (stage: RenderKind): RenderRow | undefined => {
    const stageRows = allForBoard.filter((entry) => entry.kind === stage);
    return (
      stageRows.find((entry) => entry.status === "approved") ??
      stageRows.find((entry) => entry.status === "picked") ??
      (stageRows.length === 1 ? stageRows[0] : undefined)
    );
  };

  if (kind === "confirm") {
    const source = pickBest("draft");
    if (!source) {
      throw new Error("Pick a Draft variant first so Confirm knows which layout to lock.");
    }
    return source;
  }

  const source = pickBest("confirm") ?? pickBest("draft");
  if (!source) {
    throw new Error("Pick a Confirm or Draft render first so Final has an approved layout reference.");
  }
  return source;
}

// Whether a failed generate response proves no request ever left for the
// image API. The generate route builds `diagnostics` only once the request is
// validated and the key resolved, and pushes an attempt the moment
// createImageEdit's request is under way (app/lib/image-edit.ts). So a 400 or
// 401 that carries no diagnostics, or diagnostics with no attempt, failed
// before anything was sent: an invalid payload, a missing key or reference
// file, a request already abandoned. Anything else — another status, an
// unreadable body, an attempt recorded — may have reached the API and been
// billed.
export function neverReachedImageApi(status: number, body: unknown): boolean {
  if (status !== 400 && status !== 401) return false;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const diagnostics = (body as { diagnostics?: unknown }).diagnostics;
  if (diagnostics === undefined) return true;
  if (!diagnostics || typeof diagnostics !== "object") return false;
  const attempts = (diagnostics as { attempts?: unknown }).attempts;
  return Array.isArray(attempts) && attempts.length === 0;
}

/**
 * Renders one stage (draft, confirm, or final) for a board and stores it.
 *
 * `board` must already carry the reviewer's state (notes, hero, options) —
 * buildProjectBoards applies it — because the hashes recorded here are what
 * staleness is later judged against. That is also why there is no quality
 * override here: a render made at a quality the board's saved state does not
 * name would be stale the moment it landed. A caller that wants another
 * quality saves it to the board first (renderProjectBoard in
 * autoboard-projects.ts).
 */
export async function renderBoardDraft(
  projectId: string,
  board: Board,
  instruction: string,
  options: {
    variant?: Variant;
    kind?: RenderKind;
    sourceRenderId?: string;
  } & RenderDeps,
): Promise<BoardRender> {
  options.signal?.throwIfAborted();
  const DB = await ensureRenderStorage();
  const kind = options.kind ?? "draft";
  if (!RENDER_KINDS.has(kind)) {
    throw new Error('Render kind must be "draft", "confirm", or "final".');
  }

  if (!board.items.length) throw new Error("This board has no references yet. Choose a photo for at least one slot.");

  let layoutSource: { bytes: ArrayBuffer; contentType: string } | null = null;
  let variant: Variant = options.variant ?? DEFAULT_VARIANTS[0];

  if (kind === "confirm" || kind === "final") {
    const sourceRow = await resolveLayoutSourceRender(DB, projectId, board.id, kind, options.sourceRenderId);
    if (!options.variant) {
      const matchedVariant = DEFAULT_VARIANTS.find((entry) => entry.key === sourceRow.variant);
      if (matchedVariant) variant = matchedVariant;
    }
    const sourceObject = await bucket().get(sourceRow.r2_key);
    if (!sourceObject) {
      throw new Error("The layout-reference render image is no longer stored in R2. Render a new draft first.");
    }
    layoutSource = {
      bytes: await sourceObject.arrayBuffer(),
      contentType: sourceObject.httpMetadata?.contentType || "image/png",
    };
  }

  // Draft as before; confirm and final as the CLI sends them
  // (scripts/autoboard/lib/render.mjs): the approved layout goes in as Image 1,
  // confirm at standard resolution, final at final resolution, where the
  // generate route also lifts quality to at least high.
  const renderOptions = resolveRenderOptions(board, kind);
  const forRender = boardForRender(board, instruction);
  const payload = boardPayload(forRender, variant, {
    ...renderOptions,
    layoutReference: kind !== "draft",
    renderKind: kind === "draft" ? "draft" : kind === "confirm" ? "studio" : "final",
    outputResolution: kind === "final" ? "final" : "standard",
    basename: (location) => location.split("/").pop() ?? location,
  });

  // The multipart file list has to match the payload's imageNames
  // position-for-position; both are built from orderedBoardItems, so the order
  // here is that order and not the board's own. For confirm/final, Image 1 is
  // ALWAYS the approved layout-reference render (`approved-draft.png`),
  // followed by the product files (matching scripts/autoboard/lib/render.mjs).
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  if (layoutSource) {
    form.append("image[]", new File([layoutSource.bytes], "approved-draft.png", { type: layoutSource.contentType }));
  }
  for (const item of (payload.items as { id: string; imageNames?: string[] }[]) ?? []) {
    const boardItem = forRender.items.find((entry) => entry.slotId === item.id);
    for (const [index, url] of (boardItem?.images ?? []).entries()) {
      const found = await getPhotoObject(photoIdFromUrl(url));
      if (!found) throw new Error(`A reference photo for ${item.id} is no longer stored.`);
      const bytes = await found.object.arrayBuffer();
      form.append(
        "image[]",
        new File([bytes], item.imageNames?.[index] ?? `${item.id}-${index + 1}.png`, { type: found.contentType }),
      );
    }
  }

  // Recorded before the paid call. The id is issued here, once, and never
  // reused; if this insert fails, nothing has been sent and nothing is paid.
  const id = `render-${crypto.randomUUID()}`;
  const row: RenderRow = {
    id,
    project_id: projectId,
    board_id: board.id,
    kind,
    variant: variant.key,
    status: "pending",
    r2_key: `autoboard/renders/${projectId}/${board.id}/${id}.png`,
    selection_hash: selectionHash(board, instruction),
    render_options_hash: renderOptionsHash(renderOptions),
    quality: renderOptions.quality,
    background: renderOptions.background,
    cost_usd: null,
    created_at: Date.now(),
  };
  await DB.prepare(
    `INSERT INTO autoboard_renders
       (id, project_id, board_id, kind, variant, status, r2_key, selection_hash, render_options_hash, quality, background, cost_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.id, row.project_id, row.board_id, row.kind, row.variant, row.status, row.r2_key,
      row.selection_hash, row.render_options_hash, row.quality, row.background, row.cost_usd, row.created_at,
    )
    .run();

  let response: Response;
  try {
    response = await options.generate(
      new Request(`${options.origin}/api/generate`, { method: "POST", body: form, signal: options.signal }),
    );
  } catch (error) {
    // Thrown, aborted or timed out: whether the image API saw it is unknown.
    await settleFailedRender(DB, id, false);
    throw error;
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      // not JSON — keep the raw text
    }
    await settleFailedRender(DB, id, neverReachedImageApi(response.status, parsed));
    // The generate route answers JSON with a readable message; pass it straight
    // through rather than replacing it with a generic failure.
    let message = body.slice(0, 400);
    if (parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string") {
      message = (parsed as { error: string }).error;
    }
    throw new Error(`The render failed: ${message}`);
  }

  let costUsd: number | null;
  try {
    const decoded = decodeGeneratedImage(await response.json());
    costUsd = decoded.costUsd;
    await bucket().put(row.r2_key, decoded.bytes, { httpMetadata: { contentType: decoded.contentType } });
  } catch (error) {
    // Paid for, but nothing usable stored.
    await settleFailedRender(DB, id, false);
    throw error;
  }

  const landed = await DB.prepare(
    "UPDATE autoboard_renders SET status = 'candidate', cost_usd = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(costUsd, id)
    .run();
  if (Number(landed.meta?.changes ?? 0) === 0) {
    // The pending row was deleted while the render was in flight. The image
    // has no record to belong to, so it goes too.
    await bucket().delete(row.r2_key).catch(() => undefined);
    throw new Error("The render finished after it was deleted, so it was not kept.");
  }
  return publicRender({ ...row, status: "candidate", cost_usd: costUsd });
}

export const renderBoardStage = renderBoardDraft;

// Bookkeeping after a failed render. It must never replace the render's own
// error with its own, so a failure here is swallowed: the row then stays
// `pending`, which still says "this may have been paid for".
async function settleFailedRender(DB: D1Database, id: string, neverSent: boolean): Promise<void> {
  try {
    if (neverSent) {
      await DB.prepare("DELETE FROM autoboard_renders WHERE id = ? AND status = 'pending'").bind(id).run();
    } else {
      await DB.prepare("UPDATE autoboard_renders SET status = 'failed' WHERE id = ? AND status = 'pending'").bind(id).run();
    }
  } catch {
    // See above.
  }
}

// `now` is a parameter so a test can judge ages against a fixed clock.
export async function listRenders(projectId: string, now: number = Date.now()): Promise<BoardRender[]> {
  const DB = await ensureRenderStorage();
  const result = await DB.prepare(
    "SELECT * FROM autoboard_renders WHERE project_id = ? ORDER BY board_id, created_at DESC",
  )
    .bind(projectId)
    .all<RenderRow>();
  return result.results.map((row) => publicRender(row, now));
}

const STATUSES = new Set<RenderStatus>(["candidate", "picked", "approved"]);

/**
 * Picking is exclusive per board and kind: a board has one picked draft, and
 * picking another releases the first. Without that, "the approved draft" is
 * ambiguous and the confirm stage has no single source.
 *
 * A pending or failed render has no image, so it cannot be moved to any
 * status: not picked or approved, and not candidate either, which would make
 * it look like it had one.
 */
export async function setRenderStatus(renderId: string, status: unknown): Promise<BoardRender | null> {
  if (!STATUSES.has(status as RenderStatus)) {
    throw new Error('A render is "candidate", "picked" or "approved".');
  }
  const DB = await ensureRenderStorage();
  const row = await DB.prepare("SELECT * FROM autoboard_renders WHERE id = ?").bind(renderId).first<RenderRow>();
  if (!row) return null;
  if (!hasImage(row.status)) {
    throw new Error(
      row.status === "pending"
        ? "This render is still in progress and has no image yet."
        : "This render failed and has no image, so it cannot be picked.",
    );
  }
  // One selection per board and kind. Clearing the others and marking this one
  // go out as ONE batch, which D1 runs as a transaction: two picks made at the
  // same time can no longer interleave into two selections, and a failure
  // part-way can no longer leave the board with none. Only a picked or
  // approved render is released, so a pending or failed one keeps its status.
  const statements: D1PreparedStatement[] = [];
  if (status !== "candidate") {
    statements.push(
      DB.prepare(
        "UPDATE autoboard_renders SET status = 'candidate' WHERE project_id = ? AND board_id = ? AND kind = ? AND id != ? AND status IN ('picked', 'approved')",
      ).bind(row.project_id, row.board_id, row.kind, renderId),
    );
  }
  statements.push(DB.prepare("UPDATE autoboard_renders SET status = ? WHERE id = ?").bind(status, renderId));
  await DB.batch(statements);
  return publicRender({ ...row, status: status as RenderStatus });
}

// Null for a render with no image (pending or failed): its R2 key is reserved,
// not filled.
export async function getRenderObject(renderId: string) {
  const DB = await ensureRenderStorage();
  const row = await DB.prepare("SELECT r2_key, status FROM autoboard_renders WHERE id = ?")
    .bind(renderId)
    .first<{ r2_key: string; status: RenderStatus }>();
  if (!row || !hasImage(row.status)) return null;
  const object = await bucket().get(row.r2_key);
  return object ?? null;
}

export async function deleteRender(renderId: string): Promise<boolean> {
  const DB = await ensureRenderStorage();
  const row = await DB.prepare("SELECT r2_key FROM autoboard_renders WHERE id = ?")
    .bind(renderId)
    .first<{ r2_key: string }>();
  if (!row) return false;
  await bucket().delete(row.r2_key);
  await DB.prepare("DELETE FROM autoboard_renders WHERE id = ?").bind(renderId).run();
  return true;
}

export type SettledDeleteOutcome = "deleted" | "missing" | "in_flight";

/**
 * Deletes a render the way deleteRender does, except that a `pending` row
 * younger than PENDING_RENDER_STALE_MS is refused (`in_flight`) and nothing is
 * deleted: its render may still land. A `pending` row past the cutoff is the
 * one publicRender presents as `failed`, and it is deleted like any other.
 */
export async function deleteSettledRender(renderId: string, now: number = Date.now()): Promise<SettledDeleteOutcome> {
  const DB = await ensureRenderStorage();
  const row = await DB.prepare("SELECT r2_key, status, created_at FROM autoboard_renders WHERE id = ?")
    .bind(renderId)
    .first<{ r2_key: string; status: RenderStatus; created_at: number }>();
  if (!row) return "missing";
  if (row.status === "pending" && !isStalePending(row, now)) return "in_flight";
  await bucket().delete(row.r2_key);
  await DB.prepare("DELETE FROM autoboard_renders WHERE id = ?").bind(renderId).run();
  return "deleted";
}

export async function deleteProjectRenders(projectId: string): Promise<void> {
  const DB = await ensureRenderStorage();
  const result = await DB.prepare("SELECT r2_key FROM autoboard_renders WHERE project_id = ?")
    .bind(projectId)
    .all<{ r2_key: string }>();
  for (const row of result.results) await bucket().delete(row.r2_key);
  await DB.prepare("DELETE FROM autoboard_renders WHERE project_id = ?").bind(projectId).run();
}
