"use client";

/**
 * The edits a person can make to one row from wherever it appears: pin it to
 * a slot, move it straight to another board's slot in one step, edit its
 * fields, or remove it from every board.
 *
 * The pin choices come from the same core that builds the boards — the board
 * types this row's room maps to, and each one's preset slots — so the dropdown
 * can only name a slot that exists. The lighting board has no slots to pin to
 * and is left out; a row in a room no board type maps to gets Remove only.
 */

import { useMemo, useState } from "react";
import { BOARD_KIND_LABELS, boardTypesForRoom } from "@/app/lib/autoboard/match";
import { pinChoices } from "@/app/lib/autoboard/row-edits";
import type { PreviewBoard } from "@/app/lib/autoboard/preview";
import type { CollageType } from "@/app/lib/autoboard/types";
import styles from "./review-boards.module.css";

export type Pin = { collageType: string; slotId: string };

export type MoveRowTarget = {
  unitType: string;
  roomType: string;
  pin: Pin;
};

type Props = {
  rowId: string;
  roomLabel: string;
  currentBoardId?: string;
  pin: Pin | undefined;
  boards?: PreviewBoard[];
  busy: boolean;
  onPin: (rowId: string, pin: Pin | null) => Promise<void>;
  onMove?: (rowId: string, target: MoveRowTarget) => Promise<void>;
  onRemove: (rowId: string) => Promise<void>;
  onEdit?: (rowId: string) => void;
};

const encode = (pin: Pin) => `${pin.collageType}::${pin.slotId}`;

export function RowTools({
  rowId,
  roomLabel,
  currentBoardId,
  pin,
  boards = [],
  busy,
  onPin,
  onMove,
  onRemove,
  onEdit,
}: Props) {
  const [moveOpen, setMoveOpen] = useState(false);
  const [targetBoardId, setTargetBoardId] = useState("");
  const [targetSlotId, setTargetSlotId] = useState("");

  const choices = pinChoices(boardTypesForRoom(roomLabel)).map((choice) => ({
    value: encode(choice),
    label: `pin: ${BOARD_KIND_LABELS[choice.collageType]} · ${choice.slotId}`,
  }));
  const current = pin ? encode(pin) : "";
  // A pin made when the row was in another room still shows as what it is.
  if (current && !choices.some((choice) => choice.value === current)) {
    choices.push({ value: current, label: `pin: ${pin!.collageType} · ${pin!.slotId}` });
  }

  const targetBoards = useMemo(
    () => boards.filter((board) => board.id !== currentBoardId),
    [boards, currentBoardId],
  );

  const selectedBoard = useMemo(
    () => targetBoards.find((board) => board.id === targetBoardId) ?? targetBoards[0] ?? null,
    [targetBoards, targetBoardId],
  );

  const slotOptionsForSelectedBoard = useMemo(() => {
    if (!selectedBoard) return [];
    const targetKind = selectedBoard.collageType as CollageType;
    return pinChoices([targetKind]).filter((opt) => opt.collageType === targetKind);
  }, [selectedBoard]);

  const effectiveSlotId =
    slotOptionsForSelectedBoard.some((opt) => opt.slotId === targetSlotId)
      ? targetSlotId
      : slotOptionsForSelectedBoard[0]?.slotId ?? "";

  const submitMove = async () => {
    if (!onMove || !selectedBoard || !effectiveSlotId) return;
    await onMove(rowId, {
      unitType: selectedBoard.unitType,
      roomType: selectedBoard.roomLabel,
      pin: { collageType: selectedBoard.collageType, slotId: effectiveSlotId },
    });
    setMoveOpen(false);
  };

  return (
    <div className={styles.rowToolsWrap}>
      <span className={styles.rowTools}>
        {choices.length ? (
          <select
            className={styles.select}
            aria-label="Pin this row to a slot"
            value={current}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.value;
              if (!value) {
                void onPin(rowId, null);
                return;
              }
              const [collageType, slotId] = value.split("::");
              void onPin(rowId, { collageType, slotId });
            }}
          >
            <option value="">pin: rules decide</option>
            {choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        ) : null}
        {onMove && targetBoards.length > 0 ? (
          <button
            type="button"
            className={styles.photoAction}
            aria-expanded={moveOpen}
            disabled={busy}
            onClick={() => {
              if (!moveOpen && targetBoards[0]) {
                setTargetBoardId((prev) => prev || targetBoards[0].id);
              }
              setMoveOpen((open) => !open);
            }}
          >
            {moveOpen ? "Close move" : "Move…"}
          </button>
        ) : null}
        {onEdit ? (
          <button type="button" className={styles.photoAction} disabled={busy} onClick={() => onEdit(rowId)}>
            Edit
          </button>
        ) : null}
        <button type="button" className={styles.photoAction} disabled={busy} onClick={() => void onRemove(rowId)}>
          Remove
        </button>
      </span>

      {moveOpen && selectedBoard ? (
        <div className={styles.moveRowBox} role="region" aria-label="Move item to another board">
          <select
            className={styles.select}
            aria-label="Target board"
            value={selectedBoard.id}
            disabled={busy}
            onChange={(event) => setTargetBoardId(event.target.value)}
          >
            {targetBoards.map((board) => (
              <option key={board.id} value={board.id}>
                {board.unitType} · {board.roomLabel} · {board.kindLabel}
              </option>
            ))}
          </select>
          <select
            className={styles.select}
            aria-label="Target slot"
            value={effectiveSlotId}
            disabled={busy}
            onChange={(event) => setTargetSlotId(event.target.value)}
          >
            {slotOptionsForSelectedBoard.map((opt) => (
              <option key={encode(opt)} value={opt.slotId}>
                slot: {opt.slotId}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={styles.primary}
            disabled={busy || !effectiveSlotId}
            onClick={() => void submitMove()}
          >
            Move item
          </button>
        </div>
      ) : null}
    </div>
  );
}
