import { PENDING_RENDER_STALE_MS, deleteSettledRender, setRenderStatus } from "@/app/lib/autoboard-renders";
import { jsonError, readJsonBody } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Context = { params: Promise<{ renderId: string }> };

const STALE_MINUTES = Math.ceil(PENDING_RENDER_STALE_MS / 60_000);

export async function PATCH(request: Request, context: Context) {
  try {
    const { renderId } = await context.params;
    const body = await readJsonBody<{ status?: unknown }>(request);
    const render = await setRenderStatus(renderId, body.status);
    return render
      ? Response.json({ ok: true, render })
      : Response.json({ ok: false, error: "No such render." }, { status: 404 });
  } catch (error) {
    return jsonError(error);
  }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    const { renderId } = await context.params;
    const outcome = await deleteSettledRender(renderId);
    if (outcome === "in_flight") {
      return Response.json(
        {
          ok: false,
          error: `This render is still in progress. It can be deleted once it finishes, or ${STALE_MINUTES} minutes after it started if it never does.`,
        },
        { status: 409 },
      );
    }
    return outcome === "deleted"
      ? Response.json({ ok: true })
      : Response.json({ ok: false, error: "No such render." }, { status: 404 });
  } catch (error) {
    return jsonError(error, 500);
  }
}
