import { previewBoards, sheetFacets } from "@/app/lib/autoboard/preview";
import { validateColumnMap } from "@/app/lib/autoboard/source";
import { stageCsv, stageSmartsheet } from "@/app/lib/autoboard-projects";
import { jsonError, readJsonBody, requireSheetId, requireStringList } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Staged = ReturnType<typeof stageCsv>;

function stagedResponse(staged: Staged, sheetId: string) {
  return Response.json({
    ok: true,
    source: staged.source,
    sheetId,
    columns: staged.columns,
    sampleRows: staged.sampleRows,
    detectedMap: staged.detectedMap,
    effectiveMap: staged.effectiveMap,
    missingRequired: staged.missingRequired,
    needsColumnMapping: staged.missingRequired.length > 0,
    // Facets come from the WHOLE sheet, not the filtered slice: a picker that
    // narrowed its own options as you chose would strand you.
    facets: sheetFacets(staged.rows),
    totalRowCount: staged.rows.length,
    selectedRowCount: staged.selectedRows.length,
    allRows: staged.rows,
    preview: previewBoards(staged.selectedRows),
    gaps: staged.gaps,
  });
}

/**
 * Reads a Smartsheet, or an uploaded or pasted CSV, and reports what is in it,
 * without storing anything.
 *
 * This is the sheet picker's whole job: show the unit types and rooms the sheet
 * actually contains, and — once a subsection is chosen — how many slots that
 * subsection would fill, so a person can see a choice is right before
 * committing to a project. It also reports the columns it found, a few sample
 * rows and how each column maps, so a header it does not recognise can be
 * mapped by hand (`columnMap`) before anything is created.
 */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody<{
      sheetId?: unknown;
      csvText?: unknown;
      fileName?: unknown;
      columnMap?: unknown;
      unitTypes?: unknown;
      rooms?: unknown;
    }>(request);
    const filter = {
      unitTypes: requireStringList(body.unitTypes, "unitTypes"),
      rooms: requireStringList(body.rooms, "rooms"),
    };
    const columnMap = validateColumnMap(body.columnMap);

    if (typeof body.csvText === "string") {
      const staged = stageCsv({
        csvText: body.csvText,
        fileName: typeof body.fileName === "string" ? body.fileName : undefined,
        filter,
        columnMap,
      });
      return stagedResponse(staged, "");
    }

    const sheetId = requireSheetId(body.sheetId);
    return stagedResponse(await stageSmartsheet(sheetId, filter, columnMap), sheetId);
  } catch (error) {
    return jsonError(error);
  }
}
