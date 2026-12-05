"use client";

/**
 * Any board's studio, opened from its card — empty, in progress, or ready to
 * render: its title, duplication, the hand-offs to the Generator and the
 * Workbench, and the board's whole workflow (BoardWorkflow).
 *
 * Same <dialog> idiom as AddRowDialog: `open` toggles showModal()/close()
 * rather than driving visibility with a mount/unmount, so the native Escape
 * handling and top-layer stacking come for free. It differs only in shape —
 * pinned to the left edge at 75% width instead of centered — because it holds
 * a whole board's settings/items/preview, not one form.
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { PreviewBoard } from "@/app/lib/autoboard/preview";
import type { CollageType, LibraryRow } from "@/app/lib/autoboard/types";
import { BoardEditsNotSavedError, flushBoardSaves } from "@/app/lib/board-save-registry";
import {
  openBoardInGenerator,
  openBoardInWorkbench,
  type BoardHandoffInput,
} from "@/app/lib/review-board-handoff";
import { pickFeaturedRender } from "@/app/lib/review-board-renders";
import { BoardWorkflow, type BoardRender, type BuiltBoard } from "./BoardWorkflow";
import type { MoveRowTarget, Pin } from "./RowTools";
import type { ProjectPhoto } from "./SlotPhotos";
import styles from "./review-boards.module.css";

type Props = {
  projectId: string;
  /** null closes the drawer. Only the open transition slides; close is instant,
   *  the same as AddRowDialog. */
  previewBoard: PreviewBoard | null;
  builtBoard: BuiltBoard | null;
  allBoards: PreviewBoard[];
  customTitle: string | undefined;
  renders: BoardRender[];
  photosByRow: Map<string, ProjectPhoto[]>;
  projectRows: LibraryRow[];
  pins: Record<string, Pin>;
  overriddenRowIds: Set<string>;
  manualRowIds: Set<string>;
  hasSheet: boolean;
  busy: boolean;
  /** The open board is queued or rendering in the overview's batch run. */
  batchLocked: boolean;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  onRenderActivity: (boardId: string, active: boolean) => void;
  onRenameBoard: (boardId: string, title: string | null) => Promise<void>;
  onDuplicateBoard: (board: PreviewBoard) => void;
  onPinRow: (rowId: string, pin: Pin | null) => Promise<void>;
  onMoveRow: (rowId: string, target: MoveRowTarget) => Promise<void>;
  onSwapSlot: (board: PreviewBoard, slotId: string, rowId: string) => Promise<void>;
  onAssignRowToSlot: (rowId: string, board: PreviewBoard, slotId: string) => Promise<void>;
  onRemoveRow: (rowId: string) => Promise<void>;
  onEditRow: (rowId: string) => void;
  onAddSlotItem: (board: PreviewBoard, slot: { slotId: string; role: string }) => void;
  /** Removes the whole board from the project — its rows stay, only this
   *  board's card goes. Reversible from the Removed boards list. */
  onRemoveBoard: (boardId: string) => Promise<void>;
};

// The board as the server holds it right now. A hand-off reads this after the
// board's saves have landed, rather than the props, which were rendered before
// the last keystroke reached the server.
async function readStoredBoard(
  projectId: string,
  boardId: string,
): Promise<{ preview: PreviewBoard | null; built: BuiltBoard | null }> {
  const response = await fetch(`/api/autoboard/projects/${encodeURIComponent(projectId)}`, { cache: "no-store" });
  const payload = (await response.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    project?: { preview?: { boards?: PreviewBoard[] } };
    built?: { boards?: BuiltBoard[] };
  } | null;
  if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
  return {
    preview: payload.project?.preview?.boards?.find((board) => board.id === boardId) ?? null,
    built: payload.built?.boards?.find((board) => board.id === boardId) ?? null,
  };
}

export function BoardDrawer({
  projectId,
  previewBoard,
  builtBoard,
  allBoards,
  customTitle,
  renders,
  photosByRow,
  projectRows,
  pins,
  overriddenRowIds,
  manualRowIds,
  hasSheet,
  busy,
  batchLocked,
  onClose,
  onSaved,
  onRenderActivity,
  onRenameBoard,
  onDuplicateBoard,
  onPinRow,
  onMoveRow,
  onSwapSlot,
  onAssignRowToSlot,
  onRemoveRow,
  onEditRow,
  onAddSlotItem,
  onRemoveBoard,
}: Props) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);
  const [handoffTarget, setHandoffTarget] = useState<"" | "generator" | "workbench">("");
  const [handoffError, setHandoffError] = useState("");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (previewBoard && !dialog.open) dialog.showModal();
    if (!previewBoard && dialog.open) dialog.close();
  }, [previewBoard]);

  const renaming = Boolean(previewBoard && renamingBoardId === previewBoard.id);

  const selectedPhotoCount = useMemo(() => {
    if (!previewBoard) return 0;
    let count = 0;
    for (const slot of previewBoard.slots) {
      if ((photosByRow.get(slot.rowId) ?? []).some((photo) => photo.status === "selected")) {
        count += 1;
      }
    }
    return count;
  }, [previewBoard, photosByRow]);

  // Only selected photos and a render with an image travel: a pending or
  // failed render has nothing to send as the layout.
  const buildHandoffPayload = (board: PreviewBoard, built: BuiltBoard | null): BoardHandoffInput => {
    const notesBySlot = built?.state.notes ?? {};
    const slots = board.slots.map((slot) => ({
      slotId: slot.slotId,
      role: slot.role,
      name: slot.name,
      brand: slot.brand,
      sku: slot.sku || undefined,
      note: notesBySlot[slot.slotId] || undefined,
      photoUrls: (photosByRow.get(slot.rowId) ?? [])
        .filter((photo) => photo.status === "selected")
        .map((photo) => photo.imageUrl),
    }));
    const featured = pickFeaturedRender(renders);
    return {
      boardId: board.id,
      title: board.title,
      collageType: board.collageType as CollageType,
      instruction: built?.state.instruction || undefined,
      heroItemId: built?.state.heroItemId ?? null,
      quality: built?.state.quality ?? null,
      background: built?.state.background ?? null,
      slots,
      layoutRender: featured
        ? { id: featured.id, kind: featured.kind, variant: featured.variant, imageUrl: featured.imageUrl }
        : null,
    };
  };

  const handleHandoff = async (target: "generator" | "workbench") => {
    if (!previewBoard) return;
    // The Generator keeps one saved draft; opening a board there replaces it.
    // The Workbench gets a new graph of its own, so it needs no question.
    if (
      target === "generator" &&
      !window.confirm(
        `Open ${previewBoard.title} in the Generator? This replaces the Generator's current draft — its references, notes and settings — with this board's. Nothing is rendered or spent.`,
      )
    ) {
      return;
    }
    setHandoffTarget(target);
    setHandoffError("");
    try {
      // What was just typed in the board's notes or instruction must travel
      // with it: wait for the board's saves, then read the stored board.
      try {
        await flushBoardSaves(projectId, previewBoard.id);
      } catch (cause) {
        const reason = cause instanceof BoardEditsNotSavedError ? cause.reason : (cause as Error).message;
        throw new Error(`Not opened: this board's latest changes could not be saved (${reason}).`);
      }
      const stored = await readStoredBoard(projectId, previewBoard.id);
      const payload = buildHandoffPayload(stored.preview ?? previewBoard, stored.built ?? builtBoard);
      const route = target === "generator" ? await openBoardInGenerator(payload) : await openBoardInWorkbench(payload);
      onClose();
      router.push(route);
    } catch (cause) {
      setHandoffError((cause as Error).message);
    } finally {
      setHandoffTarget("");
    }
  };

  const saveTitle = async (event: FormEvent) => {
    event.preventDefault();
    if (!previewBoard) return;
    setSavingTitle(true);
    try {
      await onRenameBoard(previewBoard.id, titleDraft.trim() || null);
      setRenamingBoardId(null);
    } finally {
      setSavingTitle(false);
    }
  };

  return (
    <dialog
      ref={ref}
      className={styles.drawer}
      onClose={onClose}
      aria-label={previewBoard ? `${previewBoard.title} studio` : "Board studio"}
    >
      {previewBoard ? (
        <>
          <div className={styles.drawerHead}>
            <div className={styles.drawerTitleGroup}>
              <span className={styles.boardRoom}>
                {previewBoard.unitType} · {previewBoard.roomLabel} · {previewBoard.kindLabel}
              </span>
              {renaming ? (
                <form className={styles.inlineRenameForm} onSubmit={(event) => void saveTitle(event)}>
                  <input
                    className={styles.input}
                    value={titleDraft}
                    aria-label="Board title"
                    autoFocus
                    onChange={(event) => setTitleDraft(event.target.value)}
                  />
                  <button type="submit" className={styles.primary} disabled={savingTitle}>
                    {savingTitle ? "Saving…" : "Save"}
                  </button>
                  {customTitle ? (
                    <button
                      type="button"
                      className={styles.photoAction}
                      disabled={savingTitle}
                      onClick={() => {
                        setSavingTitle(true);
                        void onRenameBoard(previewBoard.id, null).finally(() => {
                          setSavingTitle(false);
                          setRenamingBoardId(null);
                        });
                      }}
                    >
                      Reset
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={styles.secondary}
                    disabled={savingTitle}
                    onClick={() => {
                      setTitleDraft(previewBoard.title);
                      setRenamingBoardId(null);
                    }}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <div className={styles.titleRow}>
                  <h2 className={styles.drawerTitle}>{previewBoard.title}</h2>
                  <button
                    type="button"
                    className={styles.photoAction}
                    disabled={busy}
                    onClick={() => {
                      setTitleDraft(previewBoard.title);
                      setRenamingBoardId(previewBoard.id);
                    }}
                  >
                    Rename
                  </button>
                </div>
              )}
              {handoffError ? (
                <p className={styles.photoError} role="alert">
                  {handoffError}
                </p>
              ) : null}
            </div>
            <div className={styles.drawerHeadActions}>
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy || handoffTarget !== ""}
                onClick={() => onDuplicateBoard(previewBoard)}
                title="Copy this board as an alternate scheme with its own rows"
              >
                Duplicate
              </button>
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy || handoffTarget !== "" || selectedPhotoCount === 0}
                onClick={() => void handleHandoff("generator")}
                title={
                  selectedPhotoCount === 0
                    ? "Select at least one slot photo to open this board in the Generator"
                    : "Replaces the Generator's current draft with this board's selected photos, notes and layout"
                }
              >
                {handoffTarget === "generator" ? "Opening Generator…" : "Open in Generator"}
              </button>
              <button
                type="button"
                className={styles.photoAction}
                disabled={busy || handoffTarget !== ""}
                onClick={() => void handleHandoff("workbench")}
                title="Creates a new Workbench graph from this board's references and its featured render"
              >
                {handoffTarget === "workbench" ? "Opening Workbench…" : "Open in Workbench"}
              </button>
              <button
                type="button"
                className={styles.quiet}
                disabled={busy || handoffTarget !== ""}
                onClick={() => void onRemoveBoard(previewBoard.id)}
              >
                Remove board
              </button>
              <button type="button" className={styles.secondary} onClick={onClose}>
                Close
              </button>
            </div>
          </div>
          <div className={styles.drawerBody}>
            <BoardWorkflow
              key={previewBoard.id}
              projectId={projectId}
              previewBoard={previewBoard}
              builtBoard={builtBoard}
              allBoards={allBoards}
              renders={renders}
              photosByRow={photosByRow}
              projectRows={projectRows}
              pins={pins}
              overriddenRowIds={overriddenRowIds}
              manualRowIds={manualRowIds}
              hasSheet={hasSheet}
              busy={busy}
              batchLocked={batchLocked}
              onSaved={onSaved}
              onRenderActivity={onRenderActivity}
              onPinRow={onPinRow}
              onMoveRow={onMoveRow}
              onSwapSlot={onSwapSlot}
              onAssignRowToSlot={onAssignRowToSlot}
              onRemoveRow={onRemoveRow}
              onEditRow={onEditRow}
              onAddSlotItem={onAddSlotItem}
            />
          </div>
        </>
      ) : null}
    </dialog>
  );
}
