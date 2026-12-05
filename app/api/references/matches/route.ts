import { errorResponse } from "@/app/lib/openai-server";
import { findReferenceMatches } from "@/app/lib/reference-matches";

export const runtime = "edge";

// The search itself, its model, its normalisation and its guarded image
// checks live in app/lib/reference-matches.ts, shared with the review board's
// photo autofill. This route is the generator's door to it, unchanged.
export async function POST(request: Request) {
  try {
    const body = await request.json() as { apiKey?: string; query?: string; itemType?: string };
    const candidates = await findReferenceMatches({
      query: typeof body.query === "string" ? body.query : "",
      itemType: body.itemType,
      apiKey: body.apiKey,
    });
    return Response.json({ ok: true, candidates });
  } catch (error) {
    return errorResponse(error);
  }
}
