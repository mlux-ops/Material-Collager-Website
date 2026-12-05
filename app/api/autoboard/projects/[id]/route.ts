import {
  buildProjectBoards,
  createCustomProjectBoard,
  deleteProject,
  duplicateProjectBoard,
  excludeEmptyProjectBoards,
  excludeProjectBoardsBulk,
  getProject,
  refreshProject,
  renameProject,
  restoreProjectBoardsBulk,
  swapProjectSlotWinner,
} from "@/app/lib/autoboard-projects";
import { jsonError, readJsonBody, requireStringList } from "@/app/lib/autoboard-http";

export const runtime = "edge";

type Context = { params: Promise<{ id: string }> };

function notFound() {
  return Response.json({ ok: false, error: "No such project." }, { status: 404 });
}

export async function GET(_request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const project = await getProject(id);
    if (!project) return notFound();
    // The built boards ride along with the project: they are derived from the
    // selected photos, so caching them would just be a second thing to keep in
    // step with the grid.
    const built = await buildProjectBoards(project);
    return Response.json({ ok: true, project, built });
  } catch (error) {
    return jsonError(error, 500);
  }
}

/**
 * Project-level mutations (`refresh` re-reads the sheet):
 * - `{ action: "refresh" | "excludeEmptyBoards" | "excludeBoards" | "restoreBoards" }`
 * - `{ action: "createBoard", board: { unitType, roomLabel, collageType, title?, isolateScope? } }`
 * - `{ action: "duplicateBoard", boardId, roomSuffix?, title? }`
 * - `{ action: "swapSlot", unitType, roomLabel, collageType, slotId, rowId }`
 * - `{ name }` renames the project.
 */
export async function PATCH(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = await readJsonBody<{
      action?: unknown;
      name?: unknown;
      boardIds?: unknown;
      board?: unknown;
      boardId?: unknown;
      roomSuffix?: unknown;
      title?: unknown;
      unitType?: unknown;
      roomLabel?: unknown;
      collageType?: unknown;
      slotId?: unknown;
      rowId?: unknown;
    }>(request);

    if (body.action === "refresh") {
      const project = await refreshProject(id);
      return project ? Response.json({ ok: true, project }) : notFound();
    }
    if (body.action === "excludeEmptyBoards") {
      const project = await excludeEmptyProjectBoards(id);
      return project ? Response.json({ ok: true, project }) : notFound();
    }
    if (body.action === "excludeBoards") {
      const project = await excludeProjectBoardsBulk(id, requireStringList(body.boardIds, "boardIds"));
      return project ? Response.json({ ok: true, project }) : notFound();
    }
    if (body.action === "restoreBoards") {
      const project = await restoreProjectBoardsBulk(id, requireStringList(body.boardIds, "boardIds"));
      return project ? Response.json({ ok: true, project }) : notFound();
    }
    if (body.action === "createBoard") {
      const created = await createCustomProjectBoard(id, body.board);
      return created ? Response.json({ ok: true, ...created }) : notFound();
    }
    if (body.action === "duplicateBoard") {
      const duplicated = await duplicateProjectBoard(id, String(body.boardId ?? ""), {
        roomSuffix: body.roomSuffix,
        title: body.title,
      });
      return duplicated ? Response.json({ ok: true, ...duplicated }) : notFound();
    }
    if (body.action === "swapSlot") {
      const project = await swapProjectSlotWinner(id, {
        unitType: body.unitType,
        roomLabel: body.roomLabel,
        collageType: body.collageType,
        slotId: body.slotId,
        rowId: body.rowId,
      });
      return project ? Response.json({ ok: true, project }) : notFound();
    }
    if (typeof body.name === "string") {
      if (!(await renameProject(id, body.name))) return notFound();
      return Response.json({ ok: true, project: await getProject(id) });
    }
    throw new Error(
      'Send { action: "refresh" | "excludeEmptyBoards" | "excludeBoards" | "restoreBoards" | "createBoard" | "duplicateBoard" | "swapSlot" } or { name: "..." }.',
    );
  } catch (error) {
    return jsonError(error);
  }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    const { id } = await context.params;
    return (await deleteProject(id)) ? Response.json({ ok: true }) : notFound();
  } catch (error) {
    return jsonError(error, 500);
  }
}
