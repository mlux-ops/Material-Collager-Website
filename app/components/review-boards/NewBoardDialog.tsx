"use client";

/**
 * Declaring a board by hand, and copying one as an alternate scheme.
 *
 * NewBoardDialog declares a Kitchen, Bath or Lighting board — before any item
 * or photo is on it — through the same rule the server applies
 * (validateCustomBoard in app/lib/autoboard/row-edits.ts), run live here so a
 * room the board type cannot use is explained beside the field rather than
 * returned as a server error. Lighting boards are unit-wide: "All Rooms", or an
 * alternate such as "All Rooms — Alt 1"; the Good/Better/Best tier boards come
 * from the sheet's tags and are never declared.
 *
 * An alternate scheme of a room ("Primary Bath — Alt 1") is always declared
 * with isolateScope, as duplicateProjectBoard declares its copies: its rows
 * stay on its own boards instead of spawning a second set of automatic boards
 * or feeding the unit's lighting board. A board whose id already exists is
 * refused here, because declaring it again would silently take over (or, for
 * a removed one, bring back) that board instead of making a new one.
 *
 * DuplicateBoardDialog copies a board as "<Room> — <label>" (the next free
 * "Alt N" by default). The copy is local to the project: its rows are
 * hand-added copies, and nothing is written to the sheet.
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { BOARD_KIND_LABELS, boardTypesForRoom } from "@/app/lib/autoboard/match";
import { defaultRoomForCollageType, validateCustomBoard } from "@/app/lib/autoboard/row-edits";
import type { PreviewBoard } from "@/app/lib/autoboard/preview";
import type { CollageType } from "@/app/lib/autoboard/types";
import styles from "./review-boards.module.css";

const BOARD_KINDS = Object.keys(BOARD_KIND_LABELS) as CollageType[];

const ROOM_SUGGESTIONS_BY_KIND: Record<CollageType, string[]> = {
  kitchen_material_palette: ["Kitchen", "Kitchen — Alt 1", "Wet Bar / Kitchen"],
  appliance_collage: ["Kitchen", "Kitchen — Alt 1"],
  bathroom_fixture_collage: ["Primary Bath", "Secondary Bath", "Powder Room", "Guest Bath", "Primary Bath — Alt 1"],
  bathroom_tile_collage: ["Primary Bath", "Secondary Bath", "Powder Room", "Guest Bath", "Primary Bath — Alt 1"],
  lighting_collage: ["All Rooms", "All Rooms — Alt 1"],
};

// The room each board type needs, in words, for the guidance under the field.
const ROOM_HINT_BY_KIND: Record<CollageType, string> = {
  kitchen_material_palette: 'A kitchen room: "Kitchen", "Pantry", "Bar" or "Kitchenette", or an alternate such as "Kitchen — Alt 1".',
  appliance_collage: 'A kitchen room: "Kitchen", "Pantry", "Bar" or "Kitchenette", or an alternate such as "Kitchen — Alt 1".',
  bathroom_fixture_collage: 'A bath room: "Primary Bath", "Bath 2", "Powder Room", "Ensuite", or an alternate such as "Primary Bath — Alt 1".',
  bathroom_tile_collage: 'A bath room: "Primary Bath", "Bath 2", "Powder Room", "Ensuite", or an alternate such as "Primary Bath — Alt 1".',
  lighting_collage: 'Unit-wide only: "All Rooms", or an alternate such as "All Rooms — Alt 1".',
};

// "<Room> — <label>": a dash-separated scheme label after a room, the shape
// duplicateProjectBoard gives its copies, or one that names itself an
// alternate, scheme or option.
function isAlternateRoom(roomLabel: string): boolean {
  return /\s[—–-]\s*\S/.test(roomLabel) || /\b(alt|alternate|scheme|option)\b/i.test(roomLabel);
}

export type ExistingBoard = { id: string; title: string; removed: boolean };

type Checked = { ok: true; id: string; roomLabel: string; isolate: boolean } | { ok: false; message: string };

type NewBoardProps = {
  open: boolean;
  unitSuggestions: string[];
  roomSuggestions: string[];
  defaultUnitType?: string;
  /** Every board the project has, removed ones included, so a declaration that would collide is caught here. */
  existingBoards: ExistingBoard[];
  onClose: () => void;
  onCreate: (input: {
    unitType: string;
    roomLabel: string;
    collageType: CollageType;
    title?: string;
    isolateScope?: boolean;
  }) => Promise<void>;
};

export function NewBoardDialog({
  open,
  unitSuggestions,
  roomSuggestions,
  defaultUnitType = "",
  existingBoards,
  onClose,
  onCreate,
}: NewBoardProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [collageType, setCollageType] = useState<CollageType>("kitchen_material_palette");
  const [unitType, setUnitType] = useState("");
  const [roomLabel, setRoomLabel] = useState("Kitchen");
  const [title, setTitle] = useState("");
  const [isolateChoice, setIsolateChoice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const compatibleProjectRooms = useMemo(() => {
    return roomSuggestions.filter((room) => {
      if (collageType === "lighting_collage") {
        return /^all\s+rooms\b/i.test(room);
      }
      return boardTypesForRoom(room).includes(collageType);
    });
  }, [roomSuggestions, collageType]);

  const combinedRooms = useMemo(() => {
    const set = new Set<string>(ROOM_SUGGESTIONS_BY_KIND[collageType] ?? []);
    for (const room of compatibleProjectRooms) set.add(room);
    return [...set];
  }, [collageType, compatibleProjectRooms]);

  const handleKindChange = (nextKind: CollageType) => {
    setCollageType(nextKind);
    const defaultRoom = defaultRoomForCollageType(nextKind);
    if (nextKind === "lighting_collage") {
      if (!/^all\s+rooms\b/i.test(roomLabel.trim())) setRoomLabel(defaultRoom);
    } else if (!boardTypesForRoom(roomLabel).includes(nextKind)) {
      setRoomLabel(defaultRoom);
    }
    setError("");
  };

  const handleClose = () => {
    setError("");
    setBusy(false);
    onClose();
  };

  const effectiveUnit = unitType.trim() || defaultUnitType.trim() || unitSuggestions[0] || "Standard";
  const room = roomLabel.trim() || defaultRoomForCollageType(collageType);
  const alternate = isAlternateRoom(room);

  // The server's own rule, run on every change. A board id that already
  // exists is refused too: declaring it would take that board over.
  const checked: Checked = (() => {
    try {
      // Validated without the person's choice, so `isolate` says whether the
      // rule itself isolates this scope (an alternate, or a room with no
      // automatic board of this type).
      const def = validateCustomBoard({ unitType: effectiveUnit, roomLabel: room, collageType, isolateScope: alternate });
      const existing = existingBoards.find((board) => board.id === def.id);
      if (existing) {
        return {
          ok: false,
          message: existing.removed
            ? `${effectiveUnit} · ${def.roomLabel} already has this board, removed — restore it from Removed boards, or name an alternate such as "${def.roomLabel} — Alt 1".`
            : `${effectiveUnit} · ${def.roomLabel} already has this board ("${existing.title}"). Name an alternate such as "${def.roomLabel} — Alt 1".`,
        };
      }
      return { ok: true, id: def.id, roomLabel: def.roomLabel, isolate: def.isolateScope === true };
    } catch (cause) {
      return { ok: false, message: (cause as Error).message };
    }
  })();
  const isolateForced = alternate || (checked.ok && checked.isolate);
  const isolateScope = isolateForced || isolateChoice;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!checked.ok) return;
    setBusy(true);
    setError("");
    try {
      await onCreate({
        unitType: effectiveUnit,
        roomLabel: room,
        collageType,
        title: title.trim() || undefined,
        isolateScope,
      });
      setTitle("");
      setIsolateChoice(false);
      handleClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={ref} className={styles.dialog} onClose={handleClose} aria-labelledby="new-board-title">
      <form className={styles.dialogForm} onSubmit={(event) => void submit(event)}>
        <div className={styles.dialogHead}>
          <span className={styles.boardRoom}>New board</span>
          <h2 id="new-board-title" className={styles.dialogTitle}>
            Declare a Kitchen, Bath or Lighting board
          </h2>
          <p className={styles.help}>
            The board appears straight away, before any item or photo is on it, so its slots can be filled from here —
            or it can hold an alternate scheme for a room.
          </p>
        </div>

        <div className={styles.dialogFields}>
          <div className={`${styles.field} ${styles.fieldWide}`}>
            <label className={styles.label} htmlFor="new-board-kind">
              Board type *
            </label>
            <select
              id="new-board-kind"
              className={`${styles.select} ${styles.dialogSelect}`}
              value={collageType}
              onChange={(event) => handleKindChange(event.target.value as CollageType)}
            >
              {BOARD_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {BOARD_KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="new-board-unit">
              Unit type *
            </label>
            <input
              id="new-board-unit"
              className={styles.input}
              value={unitType}
              placeholder={defaultUnitType || unitSuggestions[0] || "Penthouse"}
              list={unitSuggestions.length ? "new-board-units" : undefined}
              onChange={(event) => setUnitType(event.target.value)}
            />
            {unitSuggestions.length ? (
              <datalist id="new-board-units">
                {unitSuggestions.map((unit) => (
                  <option key={unit} value={unit} />
                ))}
              </datalist>
            ) : null}
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="new-board-room">
              Room or scheme *
            </label>
            <input
              id="new-board-room"
              className={styles.input}
              value={roomLabel}
              required
              list="new-board-rooms"
              placeholder={defaultRoomForCollageType(collageType)}
              aria-describedby="new-board-room-hint"
              aria-invalid={!checked.ok}
              onChange={(event) => setRoomLabel(event.target.value)}
            />
            <datalist id="new-board-rooms">
              {combinedRooms.map((suggestion) => (
                <option key={suggestion} value={suggestion} />
              ))}
            </datalist>
            <p id="new-board-room-hint" className={styles.help}>
              {ROOM_HINT_BY_KIND[collageType]}
            </p>
          </div>

          <div className={`${styles.field} ${styles.fieldWide}`}>
            <label className={styles.label} htmlFor="new-board-custom-title">
              Title (optional)
            </label>
            <input
              id="new-board-custom-title"
              className={styles.input}
              value={title}
              placeholder={`${effectiveUnit} ${room} — ${BOARD_KIND_LABELS[collageType]}`}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>

          <label className={`${styles.checkboxRow} ${styles.fieldWide}`}>
            <input
              type="checkbox"
              checked={isolateScope}
              disabled={isolateForced}
              onChange={(event) => setIsolateChoice(event.target.checked)}
            />
            <span className={styles.label}>
              {alternate
                ? "Alternate scheme: its rows stay on its own boards (always, for an alternate)"
                : isolateForced
                  ? "Its rows stay on its own boards (always, for a room with no automatic board of this type)"
                  : "Keep this room's rows on declared boards only — they leave the room's automatic boards and the unit's lighting board"}
            </span>
          </label>
        </div>

        {/* Guidance, not an error: the form is simply not yet one the rule accepts. */}
        {!checked.ok ? (
          <p className={styles.help} role="status">
            {checked.message}
          </p>
        ) : null}
        {error ? (
          <p className={styles.notice} role="alert">
            {error}
          </p>
        ) : null}

        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy || !checked.ok}>
            {busy ? "Creating…" : "Create board"}
          </button>
          <button type="button" className={styles.secondary} onClick={handleClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}

// The room a duplicate will get, as duplicateProjectBoard forms it: the
// source's room without any "— Alt N" it already has, then "— <label>"; a
// label that already names a room of the board's kind is taken whole.
function duplicateRoomLabel(board: PreviewBoard, label: string): string {
  const baseRoom = board.roomLabel.replace(/\s*—\s*Alt\s*\d+$/i, "").trim();
  const clean = label.replace(/^[—-]\s*/, "").trim();
  const namesRoom =
    (board.collageType === "lighting_collage" && /\ball rooms\b/i.test(clean)) ||
    ((board.collageType === "kitchen_material_palette" || board.collageType === "appliance_collage") &&
      /\bkitchen\b|\bpantry\b|\bbar\b/i.test(clean)) ||
    ((board.collageType === "bathroom_fixture_collage" || board.collageType === "bathroom_tile_collage") &&
      /\bbath\b|\bpowder\b|\bensuite\b/i.test(clean));
  return namesRoom ? clean : `${baseRoom} — ${clean}`;
}

function duplicateId(board: PreviewBoard, label: string): string | null {
  try {
    return validateCustomBoard({
      unitType: board.unitType,
      roomLabel: duplicateRoomLabel(board, label),
      collageType: board.collageType,
      isolateScope: true,
    }).id;
  } catch {
    return null;
  }
}

// The first "Alt N" with no board yet — what the server picks when no label is
// given — offered as the starting label.
function nextFreeAlt(board: PreviewBoard, existingIds: ReadonlySet<string>): string {
  for (let counter = 1; counter < 100; counter += 1) {
    const id = duplicateId(board, `Alt ${counter}`);
    if (id && !existingIds.has(id)) return `Alt ${counter}`;
  }
  return "Alt 1";
}

type DuplicateBoardProps = {
  board: PreviewBoard | null;
  /** Every board id the project has, removed ones included. */
  existingBoardIds: string[];
  onClose: () => void;
  onDuplicate: (input: { boardId: string; roomSuffix?: string; title?: string }) => Promise<void>;
};

export function DuplicateBoardDialog({ board, existingBoardIds, onClose, onDuplicate }: DuplicateBoardProps) {
  const ref = useRef<HTMLDialogElement>(null);
  // Null until the person types: the label shown is then the next free "Alt N".
  const [labelDraft, setLabelDraft] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (board && !dialog.open) dialog.showModal();
    if (!board && dialog.open) dialog.close();
  }, [board]);

  const existingIds = useMemo(() => new Set(existingBoardIds), [existingBoardIds]);
  const defaultLabel = useMemo(() => (board ? nextFreeAlt(board, existingIds) : "Alt 1"), [board, existingIds]);
  const label = labelDraft ?? defaultLabel;

  const handleClose = () => {
    setError("");
    setBusy(false);
    setLabelDraft(null);
    onClose();
  };

  const previewRoom = board ? duplicateRoomLabel(board, label.trim() || defaultLabel) : "";
  const targetId = board ? duplicateId(board, label.trim() || defaultLabel) : null;
  const problem = !board
    ? ""
    : targetId === null
      ? `"${previewRoom}" is not a room this board type can use.`
      : targetId === board.id || existingIds.has(targetId)
        ? `${board.unitType} · ${previewRoom} already has this board. Choose another label.`
        : "";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!board || problem) return;
    setBusy(true);
    setError("");
    try {
      await onDuplicate({
        boardId: board.id,
        roomSuffix: label.trim() || undefined,
        title: title.trim() || undefined,
      });
      setTitle("");
      handleClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={ref} className={styles.dialog} onClose={handleClose} aria-labelledby="duplicate-board-title">
      {board ? (
        <form className={styles.dialogForm} onSubmit={(event) => void submit(event)}>
          <div className={styles.dialogHead}>
            <span className={styles.boardRoom}>
              Duplicate board · {board.unitType} · {board.roomLabel}
            </span>
            <h2 id="duplicate-board-title" className={styles.dialogTitle}>
              Copy {board.title} as an alternate
            </h2>
            <p className={styles.help}>
              Copies its {board.slots.length} placed item{board.slots.length === 1 ? "" : "s"}, their selected photos,
              the board&apos;s notes and render settings into a new board of its own. The copies are kept with the
              project; the sheet is not changed, and edits to either board leave the other alone.
            </p>
          </div>

          <div className={styles.dialogFields}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="duplicate-board-suffix">
                Scheme label *
              </label>
              <input
                id="duplicate-board-suffix"
                className={styles.input}
                value={label}
                placeholder={defaultLabel}
                aria-describedby="duplicate-board-room"
                aria-invalid={Boolean(problem)}
                onChange={(event) => setLabelDraft(event.target.value)}
              />
              <p id="duplicate-board-room" className={styles.help}>
                New room scope: {previewRoom}
              </p>
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="duplicate-board-custom-title">
                Title (optional)
              </label>
              <input
                id="duplicate-board-custom-title"
                className={styles.input}
                value={title}
                placeholder={`${board.unitType} ${previewRoom} — ${board.kindLabel}`}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
          </div>

          {problem ? (
            <p className={styles.help} role="status">
              {problem}
            </p>
          ) : null}
          {error ? (
            <p className={styles.notice} role="alert">
              {error}
            </p>
          ) : null}

          <div className={styles.actions}>
            <button type="submit" className={styles.primary} disabled={busy || Boolean(problem)}>
              {busy ? "Duplicating…" : "Duplicate board"}
            </button>
            <button type="button" className={styles.secondary} onClick={handleClose} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </dialog>
  );
}
