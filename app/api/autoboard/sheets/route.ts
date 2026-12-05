import { listAccessibleSheets } from "@/app/lib/autoboard-projects";
import { jsonError } from "@/app/lib/autoboard-http";

export const runtime = "edge";

/**
 * Lists the Smartsheets the configured SMARTSHEET_ACCESS_TOKEN can read, so the
 * sheet picker can offer a searchable list instead of asking for a 16-digit
 * sheet id. A read (GET /sheets on Smartsheet's API); nothing is stored.
 */
export async function GET() {
  try {
    const sheets = await listAccessibleSheets();
    return Response.json({ ok: true, sheets });
  } catch (error) {
    return jsonError(error);
  }
}
