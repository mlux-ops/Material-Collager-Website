import { POST as generate } from "@/app/api/generate/route";
import { renderProjectBoard } from "@/app/lib/autoboard-projects";
import { isRenderKind, listRenders } from "@/app/lib/autoboard-renders";
import { SUNBURST_QUALITY_OPTIONS } from "@/app/lib/autoboard/render-options";
import { DEFAULT_VARIANTS, type Variant } from "@/app/lib/autoboard/variants";
import { jsonError, readJsonBody } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Context = { params: Promise<{ id: string; boardId: string }> };

export async function GET(_request: Request, context: Context) {
  try {
    const { id, boardId } = await context.params;
    const renders = (await listRenders(id)).filter((render) => render.boardId === boardId);
    return Response.json({ ok: true, renders });
  } catch (error) {
    return jsonError(error, 500);
  }
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

/**
 * Renders one Draft, Confirm, or Final. This SPENDS MONEY — it is a POST with
 * no batching and no retry, one press to one image, so a mistaken double-click
 * costs one render rather than a set. A multi-board batch is the client
 * calling this once per board.
 *
 * `{ kind?, variant?, sourceRenderId?, quality? }`. A confirm or final with no
 * variant takes its layout source's. A quality that differs from what the board
 * would use is saved to the board BEFORE the render (renderProjectBoard).
 */
export async function POST(request: Request, context: Context) {
  try {
    const { id, boardId } = await context.params;
    const body = await readJsonBody<{
      kind?: unknown;
      variant?: unknown;
      sourceRenderId?: unknown;
      quality?: unknown;
    }>(request);

    const kind = body.kind === undefined ? "draft" : String(body.kind).trim();
    if (!isRenderKind(kind)) {
      throw new Error('Render kind must be "draft", "confirm", or "final".');
    }

    let variant: Variant | undefined;
    if (present(body.variant)) {
      const variantKey = String(body.variant).trim();
      variant = DEFAULT_VARIANTS.find((entry) => entry.key === variantKey);
      if (!variant) {
        throw new Error(`Variant "${variantKey}" is not one of ${DEFAULT_VARIANTS.map((v) => v.key).join(", ")}.`);
      }
    } else if (kind === "draft") {
      variant = DEFAULT_VARIANTS[0];
    }

    let quality: string | undefined;
    if (present(body.quality)) {
      quality = String(body.quality).trim();
      if (!SUNBURST_QUALITY_OPTIONS.includes(quality)) {
        throw new Error(`quality must be one of ${SUNBURST_QUALITY_OPTIONS.join(", ")}.`);
      }
    }

    const sourceRenderId =
      typeof body.sourceRenderId === "string" && body.sourceRenderId.trim() ? body.sourceRenderId.trim() : undefined;

    const outcome = await renderProjectBoard(
      id,
      boardId,
      { kind, ...(variant ? { variant } : {}), ...(sourceRenderId ? { sourceRenderId } : {}), ...(quality ? { quality } : {}) },
      { generate, origin: new URL(request.url).origin, signal: request.signal },
    );
    if (!outcome.ok) {
      const error = outcome.missing === "project" ? "No such project." : "No such board in this project.";
      return Response.json({ ok: false, error }, { status: 404 });
    }
    return Response.json({ ok: true, render: outcome.render }, { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
