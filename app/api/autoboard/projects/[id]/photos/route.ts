import {
  autofillProjectRowPhoto,
  discoverPhotoUrls,
  ingestPhotoFromUrl,
  ingestUploadedPhoto,
  listProjectPhotos,
} from "@/app/lib/autoboard-photos";
import { getProject, syncProjectSmartsheetPhotos } from "@/app/lib/autoboard-projects";
import { jsonError, readJsonBody, requireStringList } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Context = { params: Promise<{ id: string }> };

function notFound(error = "No such project.") {
  return Response.json({ ok: false, error }, { status: 404 });
}

export async function GET(_request: Request, context: Context) {
  try {
    const { id } = await context.params;
    return Response.json({ ok: true, photos: await listProjectPhotos(id) });
  } catch (error) {
    return jsonError(error, 500);
  }
}

/**
 * The shapes a reference arrives in, and the two ways to collect them for a
 * person to review:
 *
 * - `{ action: "discover", url }` — what a URL offers. The sheet's reference
 *   column usually holds a product PAGE, so this reports the images that page
 *   declares about itself rather than storing its HTML as a photo.
 * - `{ action: "sync-smartsheet", rowIds?, autoSelect? }` — photos embedded in
 *   or attached to the project's own Smartsheet rows, a bounded slice of rows
 *   per call. Send the answer's `remainingRowIds` back as `rowIds` until it
 *   comes back empty.
 * - `{ action: "autofill-row", rowId, role?, autoSelect?, useWebSearch? }` —
 *   one row's photo from its reference link, and only with
 *   `useWebSearch: true` a PAID web search; the answer says whether one was
 *   sent (`webSearchIssued`).
 * - `{ rowId, url }` — fetch and store that image.
 * - `{ rowId, mimeType, dataBase64 }` — store an uploaded one.
 *
 * `autoSelect` (default true) selects a photo only for a row that has none
 * selected, and never a rejected one. The plain shapes never select.
 */
export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = await readJsonBody<{
      action?: unknown;
      rowId?: unknown;
      rowIds?: unknown;
      role?: unknown;
      autoSelect?: unknown;
      useWebSearch?: unknown;
      url?: unknown;
      mimeType?: unknown;
      dataBase64?: unknown;
    }>(request);

    if (body.action === "discover") {
      return Response.json({ ok: true, ...(await discoverPhotoUrls(body.url)) });
    }

    if (body.action === "sync-smartsheet") {
      const rowIds = body.rowIds !== undefined ? requireStringList(body.rowIds, "rowIds") : undefined;
      const result = await syncProjectSmartsheetPhotos(id, {
        ...(rowIds ? { rowIds } : {}),
        autoSelect: body.autoSelect !== false,
      });
      return result ? Response.json({ ok: true, ...result }) : notFound();
    }

    if (body.action === "autofill-row") {
      const targetRowId = String(body.rowId ?? "").trim();
      if (!targetRowId) throw new Error("Send a rowId to autofill.");
      const project = await getProject(id);
      if (!project) return notFound();
      const row = project.rows.find((entry) => entry.rowId === targetRowId);
      if (!row) return notFound("Row not found in this project.");
      const result = await autofillProjectRowPhoto({
        projectId: project.id,
        row,
        role: typeof body.role === "string" ? body.role : undefined,
        autoSelect: body.autoSelect !== false,
        // Paid: only an explicit true turns it on.
        useWebSearch: body.useWebSearch === true,
      });
      return Response.json({ ok: true, ...result });
    }

    const rowId = String(body.rowId ?? "").trim();
    if (!rowId) throw new Error("Which row is this photo for? Send a rowId.");

    const photo = body.url
      ? await ingestPhotoFromUrl(id, rowId, body.url)
      : await ingestUploadedPhoto(id, rowId, body);
    return Response.json({ ok: true, photo }, { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
