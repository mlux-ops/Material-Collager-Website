import {
  createBlankProject,
  createCsvProject,
  createProject,
  createProjectFromRows,
  listProjects,
} from "@/app/lib/autoboard-projects";
import { validateColumnMap } from "@/app/lib/autoboard/source";
import { jsonError, readJsonBody, requireSheetId, requireStringList } from "@/app/lib/autoboard-http";

export const runtime = "edge";

export async function GET() {
  try {
    return Response.json({ ok: true, projects: await listProjects() });
  } catch (error) {
    return jsonError(error, 500);
  }
}

export async function POST(request: Request) {
  try {
    const body = await readJsonBody<{
      name?: unknown;
      sheetId?: unknown;
      csvText?: unknown;
      fileName?: unknown;
      columnMap?: unknown;
      unitTypes?: unknown;
      rooms?: unknown;
      excludedBoardIds?: unknown;
      rows?: unknown;
      source?: unknown;
      blank?: unknown;
    }>(request);

    // Nothing in it yet: rows are added by hand afterwards.
    if (body.blank === true) {
      const blank = await createBlankProject({ name: String(body.name ?? "").trim() });
      return Response.json({ ok: true, project: blank }, { status: 201 });
    }

    const unitTypes = requireStringList(body.unitTypes, "unitTypes");
    const rooms = requireStringList(body.rooms, "rooms");
    const excludedBoardIds = requireStringList(body.excludedBoardIds, "excludedBoardIds");
    const columnMap = validateColumnMap(body.columnMap);

    // An uploaded or pasted CSV schedule: no sheet behind it, like imported rows.
    if (typeof body.csvText === "string") {
      const csvProject = await createCsvProject({
        name: String(body.name ?? "").trim(),
        csvText: body.csvText,
        fileName: typeof body.fileName === "string" ? body.fileName : undefined,
        columnMap,
        filter: { unitTypes, rooms },
        excludedBoardIds,
      });
      return Response.json({ ok: true, project: csvProject }, { status: 201 });
    }

    // Rows supplied directly: a tracked project definition, which has no
    // Smartsheet of its own. See scripts/autoboard/seed-web-project.mjs.
    if (body.rows !== undefined) {
      const imported = await createProjectFromRows({
        name: String(body.name ?? "").trim(),
        rows: body.rows as unknown[],
        source: body.source === undefined ? undefined : String(body.source),
        filter: { unitTypes, rooms },
        excludedBoardIds,
      });
      return Response.json({ ok: true, project: imported }, { status: 201 });
    }

    const project = await createProject({
      name: String(body.name ?? "").trim(),
      sheetId: requireSheetId(body.sheetId),
      filter: {
        unitTypes,
        rooms,
        ...(columnMap ? { columnMap } : {}),
      },
      excludedBoardIds,
    });
    return Response.json({ ok: true, project }, { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
