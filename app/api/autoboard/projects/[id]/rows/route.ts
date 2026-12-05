import { addProjectRow, projectRowForm } from "@/app/lib/autoboard-projects";
import { jsonError, readJsonBody } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Context = { params: Promise<{ id: string }> };

function notFound() {
  return Response.json({ ok: false, error: "No such project." }, { status: 404 });
}

/**
 * The form for adding a row: one field per sheet column, or the manual set
 * (always the manual set with `?mode=local`).
 */
export async function GET(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const url = new URL(request.url);
    const localOnly = url.searchParams.get("mode") === "local";
    const form = await projectRowForm(id, { localOnly });
    return form ? Response.json({ ok: true, form }) : notFound();
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * `{ values, localOnly?, pin? }`, keyed by the form's field keys. With a sheet
 * behind the project (and `localOnly !== true`) the row is written into the
 * sheet and the project re-read; otherwise it is stored as a local manual row.
 * When `pin` is supplied, the new row is immediately pinned to that slot. Either
 * way the response carries the updated project and where the row went.
 */
export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = await readJsonBody<{ values?: unknown; localOnly?: unknown; pin?: unknown }>(request);
    if (!body.values || typeof body.values !== "object" || Array.isArray(body.values)) {
      throw new Error("Send { values: { <field key>: <value> } }.");
    }
    const result = await addProjectRow(id, body.values as Record<string, unknown>, {
      localOnly: body.localOnly === true,
      pin: body.pin,
    });
    return result ? Response.json({ ok: true, ...result }, { status: 201 }) : notFound();
  } catch (error) {
    return jsonError(error);
  }
}
