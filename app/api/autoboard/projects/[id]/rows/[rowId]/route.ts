import {
  moveProjectRow,
  setProjectRowExcluded,
  setProjectRowOverride,
  setProjectRowPin,
} from "@/app/lib/autoboard-projects";
import { jsonError, readJsonBody } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Context = { params: Promise<{ id: string; rowId: string }> };

function notFound() {
  return Response.json({ ok: false, error: "No such project." }, { status: 404 });
}

/**
 * One row's edits. `{ excluded: true }` removes it from every board (and
 * `false` restores it); `{ pin: { collageType, slotId } }` places it on a slot,
 * `{ pin: null }` lets the rules decide again; `{ override: { ... } }` updates
 * row fields locally (surviving sheet refreshes), `{ override: null }` resets.
 * When `override` and `pin` arrive together (cross-board move), `moveProjectRow`
 * commits both atomically in a single D1 batch.
 */
export async function PATCH(request: Request, context: Context) {
  try {
    const { id, rowId } = await context.params;
    const body = await readJsonBody<{ excluded?: unknown; pin?: unknown; override?: unknown }>(request);
    if (body.excluded === undefined && body.pin === undefined && body.override === undefined) {
      throw new Error("Send { excluded }, { pin }, and/or { override }.");
    }
    let project = null;
    if (body.override !== undefined && body.pin !== undefined) {
      project = await moveProjectRow(id, rowId, { override: body.override, pin: body.pin });
      if (!project) return notFound();
    } else {
      if (body.override !== undefined) {
        project = await setProjectRowOverride(id, rowId, body.override);
        if (!project) return notFound();
      }
      if (body.pin !== undefined) {
        project = await setProjectRowPin(id, rowId, body.pin);
        if (!project) return notFound();
      }
    }
    if (body.excluded !== undefined) {
      project = await setProjectRowExcluded(id, rowId, body.excluded === true);
      if (!project) return notFound();
    }
    return Response.json({ ok: true, project });
  } catch (error) {
    return jsonError(error);
  }
}
