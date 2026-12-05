"use client";

/**
 * Editing one row's fields, kept with the project.
 *
 * Updates a row's item name, unit type, room, cost code, SKU, quantity,
 * reference URL or status through PATCH .../rows/[rowId] `{ override }`. The
 * edit is stored beside the project and laid over the sheet's values on every
 * read, so it survives a refresh; the Smartsheet itself is never written (an
 * added item is, AddRowDialog's case, but an edit is not). Changing the unit
 * type or room moves the row onto that room's boards straight away.
 *
 * Only the fields a person changed are sent. The server merges an override
 * into the one already stored, so a field left alone keeps following the
 * sheet; sending every field would freeze them all at today's values. Reset
 * drops the whole override.
 */

import { useEffect, useRef, useState, type FormEvent } from "react";
import { isManualRowId } from "@/app/lib/autoboard/row-edits";
import type { LibraryRow } from "@/app/lib/autoboard/types";
import styles from "./review-boards.module.css";

const JSON_HEADERS = { "content-type": "application/json" };

const STATUSES = ["preferred", "alternative", "pending"];

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const payload = (await response.json().catch(() => null)) as
    | ({ ok: boolean; error?: string } & Record<string, unknown>)
    | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error ?? `Request failed with HTTP ${response.status}.`);
  }
  return payload as T;
}

type Props = {
  projectId: string;
  row: LibraryRow | null;
  hasOverride: boolean;
  suggestions: {
    unitTypes: string[];
    rooms: string[];
    costCodes: string[];
  };
  onClose: () => void;
  onSaved: () => void | Promise<void>;
};

export function EditRowDialog({ projectId, row, hasOverride, suggestions, onClose, onSaved }: Props) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (row && !dialog.open) dialog.showModal();
    if (!row && dialog.open) dialog.close();
  }, [row]);

  return (
    <dialog ref={ref} className={styles.dialog} onClose={onClose} aria-labelledby="edit-row-title">
      {row ? (
        <EditRowForm
          key={row.rowId}
          projectId={projectId}
          row={row}
          hasOverride={hasOverride}
          suggestions={suggestions}
          onClose={onClose}
          onSaved={onSaved}
        />
      ) : null}
    </dialog>
  );
}

function EditRowForm({
  projectId,
  row,
  hasOverride,
  suggestions,
  onClose,
  onSaved,
}: Omit<Props, "row"> & { row: LibraryRow }) {
  const [itemName, setItemName] = useState(row.itemName);
  const [unitType, setUnitType] = useState(row.unitType);
  const [roomType, setRoomType] = useState(row.roomLabel || row.roomOriginal);
  const [costCode, setCostCode] = useState(row.costCode);
  const [sku, setSku] = useState(row.sku);
  const [qty, setQty] = useState(String(row.qty || 1));
  const [reference, setReference] = useState(row.reference);
  const [status, setStatus] = useState(row.status);
  const [busy, setBusy] = useState<"" | "saving" | "resetting">("");
  const [error, setError] = useState("");

  const manual = isManualRowId(row.rowId);
  const initialRoom = row.roomLabel || row.roomOriginal;
  const initialQty = String(row.qty || 1);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const changed: Record<string, string | number> = {};
    if (itemName !== row.itemName) changed.itemName = itemName;
    if (unitType !== row.unitType) changed.unitType = unitType;
    if (roomType !== initialRoom) changed.roomType = roomType;
    if (costCode !== row.costCode) changed.costCode = costCode;
    if (sku !== row.sku) changed.sku = sku;
    // Sent as typed: the server refuses a quantity that is not a positive number.
    if (qty !== initialQty) changed.qty = qty;
    if (reference !== row.reference) changed.reference = reference;
    if (status !== row.status) changed.status = status;
    if (!Object.keys(changed).length) {
      onClose();
      return;
    }
    setBusy("saving");
    setError("");
    try {
      await api(`/api/autoboard/projects/${encodeURIComponent(projectId)}/rows/${encodeURIComponent(row.rowId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ override: changed }),
      });
      await onSaved();
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy("");
    }
  };

  const resetOverride = async () => {
    setBusy("resetting");
    setError("");
    try {
      await api(`/api/autoboard/projects/${encodeURIComponent(projectId)}/rows/${encodeURIComponent(row.rowId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ override: null }),
      });
      await onSaved();
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy("");
    }
  };

  return (
    <form className={styles.dialogForm} onSubmit={(event) => void submit(event)}>
      <div className={styles.dialogHead}>
        <span className={styles.boardRoom}>Row edit · {row.rowId}</span>
        <h2 id="edit-row-title" className={styles.dialogTitle}>
          Edit item details
        </h2>
        <p className={styles.help}>
          {manual
            ? "Stored with the project. Changing the unit type or room moves this item to that room’s boards."
            : "Stored with the project; the Smartsheet is not changed, and the edit stays on top of the sheet’s values after a refresh. Changing the unit type or room moves this item to that room’s boards."}
        </p>
      </div>

      <div className={styles.dialogFields}>
        <div className={`${styles.field} ${styles.fieldWide}`}>
          <label className={styles.label} htmlFor="edit-row-itemName">
            Item name *
          </label>
          <input
            id="edit-row-itemName"
            className={styles.input}
            required
            value={itemName}
            onChange={(event) => setItemName(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="edit-row-unitType">
            Unit type *
          </label>
          <input
            id="edit-row-unitType"
            className={styles.input}
            required
            list="edit-row-units"
            autoComplete="off"
            value={unitType}
            onChange={(event) => setUnitType(event.target.value)}
          />
          <datalist id="edit-row-units">
            {suggestions.unitTypes.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="edit-row-roomType">
            Room *
          </label>
          <input
            id="edit-row-roomType"
            className={styles.input}
            required
            list="edit-row-rooms"
            autoComplete="off"
            value={roomType}
            onChange={(event) => setRoomType(event.target.value)}
          />
          <datalist id="edit-row-rooms">
            {suggestions.rooms.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="edit-row-costCode">
            Cost code
          </label>
          <input
            id="edit-row-costCode"
            className={styles.input}
            list="edit-row-costcodes"
            autoComplete="off"
            value={costCode}
            onChange={(event) => setCostCode(event.target.value)}
          />
          <datalist id="edit-row-costcodes">
            {suggestions.costCodes.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="edit-row-sku">
            SKU
          </label>
          <input
            id="edit-row-sku"
            className={styles.input}
            value={sku}
            onChange={(event) => setSku(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="edit-row-qty">
            Quantity
          </label>
          <input
            id="edit-row-qty"
            className={styles.input}
            inputMode="decimal"
            value={qty}
            onChange={(event) => setQty(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="edit-row-status">
            Status
          </label>
          <select
            id="edit-row-status"
            className={`${styles.select} ${styles.dialogSelect}`}
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="">—</option>
            <option value="preferred">preferred</option>
            <option value="alternative">alternative</option>
            <option value="pending">pending</option>
            {/* A status the sheet uses that is none of the three stays choosable, so the form never shows a different one. */}
            {row.status && !STATUSES.includes(row.status) ? <option value={row.status}>{row.status}</option> : null}
          </select>
          <p className={styles.help}>Only &ldquo;alternative&rdquo; changes anything: such an item never wins a slot by itself.</p>
        </div>

        <div className={`${styles.field} ${styles.fieldWide}`}>
          <label className={styles.label} htmlFor="edit-row-reference">
            Reference URL
          </label>
          <input
            id="edit-row-reference"
            className={styles.input}
            value={reference}
            placeholder="https://…"
            onChange={(event) => setReference(event.target.value)}
          />
        </div>
      </div>

      {error ? (
        <p className={styles.notice} role="alert">
          {error}
        </p>
      ) : null}

      <div className={styles.dialogFootRow}>
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy !== ""}>
            {busy === "saving" ? "Saving…" : "Save changes"}
          </button>
          <button type="button" className={styles.secondary} onClick={onClose} disabled={busy !== ""}>
            Cancel
          </button>
        </div>
        {hasOverride ? (
          <button
            type="button"
            className={styles.quiet}
            onClick={() => void resetOverride()}
            disabled={busy !== ""}
          >
            {busy === "resetting" ? "Resetting…" : manual ? "Undo edits" : "Reset to sheet"}
          </button>
        ) : null}
      </div>
    </form>
  );
}
