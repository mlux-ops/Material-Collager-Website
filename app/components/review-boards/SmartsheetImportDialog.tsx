"use client";

/**
 * Starting a project from a Smartsheet or a CSV, and choosing its boards.
 *
 * A sheet is picked from the ones SMARTSHEET_ACCESS_TOKEN can see (GET
 * /api/autoboard/sheets) or by its ID; a CSV is uploaded, dropped or pasted.
 * Either is read by POST /api/autoboard/sheet, which detects the columns; the
 * mapper shows sample rows and lets a person correct the mapping, which is
 * stored with the project so a later Re-read uses the same columns. The
 * proposed boards are previewed with the same core the project uses; boards
 * with 2+ slots start selected, and every board left unselected is created
 * removed — restorable from the project's Removed boards list, not lost.
 *
 * Nothing is stored until Create project. The optional photo autofill that
 * follows uses the free sources only (the sheet's own images, then each row's
 * product link); the paid web search is never started from here.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { BOARD_KIND_LABELS } from "@/app/lib/autoboard/match";
import {
  filterProposedBoards,
  filterRows,
  previewBoards,
  summarizeProposals,
  type SheetFacets,
} from "@/app/lib/autoboard/preview";
import {
  COLUMN_FIELDS,
  COLUMN_FIELD_LABELS,
  WEB_REQUIRED_COLUMN_FIELDS,
  type ColumnField,
  type ColumnMap,
  type DetectedColumnOption,
} from "@/app/lib/autoboard/source";
import type { CollageType, LibraryRow } from "@/app/lib/autoboard/types";
import styles from "./review-boards.module.css";

const JSON_HEADERS = { "content-type": "application/json" };

const BOARD_KINDS = Object.keys(BOARD_KIND_LABELS) as CollageType[];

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

function toggleValue<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

type Props<TProject> = {
  open: boolean;
  onClose: () => void;
  onCreated: (project: TProject, options?: { autofillPhotos?: boolean }) => void | Promise<void>;
};

type RemoteSheet = {
  id: string;
  name: string;
  modifiedAt: string | null;
  permalink: string | null;
};

type SourceMode = "smartsheet" | "csv";

type StageResponse = {
  source: string;
  sheetId?: string;
  title?: string;
  columns: DetectedColumnOption[];
  sampleRows: Record<string, string>[];
  detectedMap: ColumnMap;
  effectiveMap: ColumnMap;
  missingRequired: ColumnField[];
  needsColumnMapping: boolean;
  facets: SheetFacets;
  allRows: LibraryRow[];
};

function formatSheetDate(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function defaultUncheckedForProposals(rows: LibraryRow[]): Set<string> {
  const preview = previewBoards(rows);
  const unchecked = new Set<string>();
  // Pre-uncheck 0-slot and 1-slot partial boards by default so noisy sheets
  // don't flood the project with unrenderable boards unless explicitly checked.
  const hasViable = preview.boards.some((board) => board.slots.length >= 2);
  if (!hasViable) return unchecked;
  for (const board of preview.boards) {
    if (board.slots.length < 2) unchecked.add(board.id);
  }
  return unchecked;
}

export function SmartsheetImportDialog<TProject>({ open, onClose, onCreated }: Props<TProject>) {
  const ref = useRef<HTMLDialogElement>(null);
  const csvFileInput = useRef<HTMLInputElement>(null);

  const [sourceMode, setSourceMode] = useState<SourceMode>("smartsheet");
  const [sheetId, setSheetId] = useState("");
  const [csvText, setCsvText] = useState("");
  const [csvFileName, setCsvFileName] = useState("");
  const [dragActive, setDragActive] = useState(false);

  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [allRows, setAllRows] = useState<LibraryRow[] | null>(null);
  const [facets, setFacets] = useState<SheetFacets | null>(null);

  // Column inspection & interactive mapping state
  const [columns, setColumns] = useState<DetectedColumnOption[]>([]);
  const [sampleRows, setSampleRows] = useState<Record<string, string>[]>([]);
  const [columnMapDraft, setColumnMapDraft] = useState<ColumnMap>({});
  const [appliedColumnMap, setAppliedColumnMap] = useState<ColumnMap>({});
  const [missingRequired, setMissingRequired] = useState<ColumnField[]>([]);
  const [mapperExpanded, setMapperExpanded] = useState(false);

  const colTitle = useCallback(
    (key: string | undefined) => {
      if (!key) return "";
      return columns.find((col) => col.key === key)?.title ?? key;
    },
    [columns],
  );

  // Accessible Smartsheets discovered via SMARTSHEET_ACCESS_TOKEN
  const [availableSheets, setAvailableSheets] = useState<RemoteSheet[] | null>(null);
  const [sheetsLoading, setSheetsLoading] = useState(false);
  const [sheetsError, setSheetsError] = useState("");
  const [sheetQuery, setSheetQuery] = useState("");

  const [unitTypes, setUnitTypes] = useState<string[]>([]);
  const [rooms, setRooms] = useState<string[]>([]);
  const [collageTypes, setCollageTypes] = useState<CollageType[]>([]);
  const [hideEmpty, setHideEmpty] = useState(true);
  const [autofillPhotos, setAutofillPhotos] = useState(true);
  const [search, setSearch] = useState("");
  const [uncheckedIds, setUncheckedIds] = useState<Set<string>>(() => new Set());

  const [busy, setBusy] = useState<"" | "reading" | "creating">("");
  const [error, setError] = useState("");

  const loadAvailableSheets = useCallback(async () => {
    setSheetsLoading(true);
    setSheetsError("");
    try {
      const payload = await api<{ sheets: RemoteSheet[] }>("/api/autoboard/sheets");
      setAvailableSheets(payload.sheets);
    } catch (cause) {
      setAvailableSheets(null);
      setSheetsError((cause as Error).message);
    } finally {
      setSheetsLoading(false);
    }
  }, []);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const loadedSheetsOnce = useRef(false);
  useEffect(() => {
    if (!open || loadedSheetsOnce.current) return;
    loadedSheetsOnce.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const payload = await api<{ sheets: RemoteSheet[] }>("/api/autoboard/sheets");
        if (!cancelled) {
          setAvailableSheets(payload.sheets);
          setSheetsError("");
        }
      } catch (cause) {
        if (!cancelled) {
          setAvailableSheets(null);
          setSheetsError((cause as Error).message);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  const resetStagedData = () => {
    setAllRows(null);
    setFacets(null);
    setSource("");
    setColumns([]);
    setSampleRows([]);
    setColumnMapDraft({});
    setAppliedColumnMap({});
    setMissingRequired([]);
    setMapperExpanded(false);
    setUnitTypes([]);
    setRooms([]);
    setCollageTypes([]);
    setSearch("");
    setUncheckedIds(new Set());
  };

  const applyStagePayload = useCallback(
    (payload: StageResponse, suggestedName?: string) => {
      setColumns(payload.columns ?? []);
      setSampleRows(payload.sampleRows ?? []);
      setColumnMapDraft(payload.effectiveMap ?? {});
      setAppliedColumnMap(payload.effectiveMap ?? {});
      setMissingRequired(payload.missingRequired ?? []);
      setMapperExpanded(Boolean(payload.needsColumnMapping));
      setAllRows(payload.allRows);
      setFacets(payload.facets);
      setSource(payload.source);
      setUnitTypes([]);
      setRooms([]);
      setCollageTypes([]);
      setSearch("");
      setUncheckedIds(defaultUncheckedForProposals(payload.allRows));
      const nextTitle = suggestedName?.trim() || payload.title?.trim();
      if (nextTitle && !name.trim()) {
        setName(nextTitle.replace(/\.csv$/i, ""));
      }
    },
    [name],
  );

  const stageSource = useCallback(
    async (opts?: {
      mode?: SourceMode;
      overrideSheetId?: string;
      overrideCsvText?: string;
      overrideFileName?: string;
      suggestedName?: string;
      customMap?: ColumnMap;
    }) => {
      const mode = opts?.mode ?? sourceMode;
      setBusy("reading");
      setError("");
      try {
        if (mode === "smartsheet") {
          const trimmed = (opts?.overrideSheetId ?? sheetId).trim();
          if (!trimmed) return;
          if (opts?.overrideSheetId !== undefined) setSheetId(trimmed);
          const payload = await api<StageResponse>("/api/autoboard/sheet", {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({
              sheetId: trimmed,
              columnMap: opts?.customMap,
            }),
          });
          applyStagePayload(payload, opts?.suggestedName || (!name.trim() ? `Sheet ${trimmed}` : undefined));
        } else {
          const rawCsv = opts?.overrideCsvText ?? csvText;
          const fileLabel = (opts?.overrideFileName ?? csvFileName).trim() || "spec-import.csv";
          if (!rawCsv.trim()) return;
          const payload = await api<StageResponse>("/api/autoboard/sheet", {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({
              csvText: rawCsv,
              fileName: fileLabel,
              columnMap: opts?.customMap,
            }),
          });
          applyStagePayload(payload, opts?.suggestedName || fileLabel.replace(/\.csv$/i, ""));
        }
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy("");
      }
    },
    [sourceMode, sheetId, csvText, csvFileName, name, applyStagePayload],
  );

  const handleCsvFile = useCallback(
    async (file: File | null | undefined) => {
      if (!file) return;
      if (file.size > 5 * 1024 * 1024) {
        setError("CSV file exceeds the 5 MB limit.");
        return;
      }
      const text = await file.text();
      setSourceMode("csv");
      setCsvFileName(file.name);
      setCsvText(text);
      if (!name.trim()) setName(file.name.replace(/\.csv$/i, ""));
      await stageSource({
        mode: "csv",
        overrideCsvText: text,
        overrideFileName: file.name,
        suggestedName: file.name.replace(/\.csv$/i, ""),
      });
    },
    [name, stageSource],
  );

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void handleCsvFile(file);
  };

  const filteredSheets = useMemo(() => {
    if (!availableSheets) return [];
    const q = sheetQuery.trim().toLowerCase();
    if (!q) return availableSheets;
    return availableSheets.filter(
      (sheet) => sheet.name.toLowerCase().includes(q) || sheet.id.includes(q),
    );
  }, [availableSheets, sheetQuery]);

  const scopedRows = useMemo(
    () => (allRows ? filterRows(allRows, { unitTypes, rooms }) : []),
    [allRows, unitTypes, rooms],
  );

  const basePreview = useMemo(
    () => (allRows ? previewBoards(scopedRows) : null),
    [allRows, scopedRows],
  );

  const summary = useMemo(
    () => summarizeProposals(basePreview?.boards ?? []),
    [basePreview],
  );

  const shownBoards = useMemo(
    () =>
      filterProposedBoards(basePreview?.boards ?? [], {
        collageTypes,
        hideEmpty,
        search,
      }),
    [basePreview, collageTypes, hideEmpty, search],
  );

  const selectedBoards = useMemo(
    () => shownBoards.filter((board) => !uncheckedIds.has(board.id)),
    [shownBoards, uncheckedIds],
  );

  const visibleRoomFacets = useMemo(() => {
    if (!facets) return [];
    if (!unitTypes.length) return facets.rooms;
    const chosenUnits = new Set(unitTypes.map((u) => u.toLowerCase()));
    const chosenRooms = new Set(rooms.map((r) => r.toLowerCase()));
    return facets.rooms.filter(
      (room) =>
        chosenRooms.has(room.value.toLowerCase()) ||
        room.unitTypes.some((unit) => chosenUnits.has(unit.toLowerCase())),
    );
  }, [facets, unitTypes, rooms]);

  const toggleBoard = (boardId: string) => {
    setUncheckedIds((current) => {
      const next = new Set(current);
      if (next.has(boardId)) next.delete(boardId);
      else next.add(boardId);
      return next;
    });
  };

  const selectViableOnly = () => {
    const next = new Set<string>();
    for (const board of shownBoards) {
      if (board.slots.length < 2) next.add(board.id);
    }
    setUncheckedIds(next);
  };

  const selectAllShown = () => setUncheckedIds(new Set());

  const clearShown = () => {
    setUncheckedIds(new Set(shownBoards.map((board) => board.id)));
  };

  const draftMissingRequired = useMemo(
    () => WEB_REQUIRED_COLUMN_FIELDS.filter((field) => !columnMapDraft[field]?.trim()),
    [columnMapDraft],
  );

  const applyColumnMapping = () => {
    void stageSource({ customMap: columnMapDraft });
  };

  const createProject = useCallback(async () => {
    if (!basePreview || missingRequired.length > 0) return;
    setBusy("creating");
    setError("");
    try {
      const keepIds = new Set(selectedBoards.map((board) => board.id));
      const excludedBoardIds = basePreview.boards
        .filter((board) => !keepIds.has(board.id))
        .map((board) => board.id);
      const body =
        sourceMode === "smartsheet"
          ? {
              name: name.trim() || `Sheet ${sheetId.trim()}`,
              sheetId: sheetId.trim(),
              columnMap: appliedColumnMap,
              unitTypes,
              rooms,
              excludedBoardIds,
            }
          : {
              name: name.trim() || csvFileName.replace(/\.csv$/i, "") || "CSV Import",
              csvText,
              fileName: csvFileName || "spec-import.csv",
              columnMap: appliedColumnMap,
              unitTypes,
              rooms,
              excludedBoardIds,
            };
      const payload = await api<{ project: TProject }>("/api/autoboard/projects", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      });
      const shouldAutofill = autofillPhotos;
      await onCreated(payload.project, { autofillPhotos: shouldAutofill });
      resetStagedData();
      setSheetId("");
      setCsvText("");
      setCsvFileName("");
      setName("");
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy("");
    }
  }, [
    basePreview,
    missingRequired.length,
    selectedBoards,
    sourceMode,
    name,
    sheetId,
    appliedColumnMap,
    unitTypes,
    rooms,
    csvFileName,
    csvText,
    autofillPhotos,
    onCreated,
    onClose,
  ]);

  const hasInspectedColumns = columns.length > 0;

  return (
    <dialog
      ref={ref}
      className={`${styles.dialog} ${styles.importDialog}`}
      onClose={onClose}
      onCancel={(event) => {
        // Escape while the project is being created would hide a request that
        // still lands; the dialog closes itself once it has.
        if (busy === "creating") event.preventDefault();
      }}
      aria-labelledby="import-sheet-title"
    >
      <div className={styles.importWrap}>
        <header className={styles.importHead}>
          <div>
            <span className={styles.boardRoom}>Spec ingestion &amp; board staging</span>
            <h2 id="import-sheet-title" className={styles.dialogTitle}>
              Import &amp; stage boards from Smartsheet or CSV
            </h2>
          </div>
          <div className={styles.actions}>
            <div className={styles.chips} role="group" aria-label="Import source">
              <button
                type="button"
                className={styles.chip}
                aria-pressed={sourceMode === "smartsheet"}
                onClick={() => {
                  if (sourceMode !== "smartsheet") {
                    setSourceMode("smartsheet");
                    resetStagedData();
                    setError("");
                  }
                }}
              >
                Smartsheet
              </button>
              <button
                type="button"
                className={styles.chip}
                aria-pressed={sourceMode === "csv"}
                onClick={() => {
                  if (sourceMode !== "csv") {
                    setSourceMode("csv");
                    resetStagedData();
                    setError("");
                  }
                }}
              >
                CSV Upload / Paste
              </button>
            </div>
            <button type="button" className={styles.secondary} onClick={onClose} disabled={busy === "creating"}>
              Close
            </button>
          </div>
        </header>

        {sourceMode === "smartsheet" ? (
          <div className={styles.importSheetBar}>
            <div className={styles.importSheetInput}>
              <label className={styles.label} htmlFor="import-sheet-id">
                Smartsheet ID
              </label>
              <input
                id="import-sheet-id"
                className={styles.input}
                value={sheetId}
                inputMode="numeric"
                placeholder="6391628162879364"
                onChange={(event) => {
                  setSheetId(event.target.value);
                  if (allRows || columns.length) resetStagedData();
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void stageSource({ mode: "smartsheet" });
                  }
                }}
              />
            </div>
            <button
              type="button"
              className={styles.primary}
              onClick={() => void stageSource({ mode: "smartsheet" })}
              disabled={!sheetId.trim() || busy !== ""}
            >
              {busy === "reading" ? "Reading sheet…" : hasInspectedColumns ? "Re-read sheet" : "Read sheet"}
            </button>
          </div>
        ) : (
          <div
            className={`${styles.csvBar} ${dragActive ? styles.csvBarActive : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
          >
            <div className={styles.csvControlsRow}>
              <div className={styles.csvDropSummary}>
                <span className={styles.label}>
                  {csvFileName ? `CSV loaded: ${csvFileName}` : "Upload a .csv export or paste tabular spec rows"}
                </span>
                <span className={styles.help}>
                  Works with Smartsheet CSV exports, Excel/Numbers CSVs, or custom finish schedules (up to 5 MB).
                </span>
              </div>
              <div className={styles.actions}>
                <label className={styles.secondary}>
                  Choose CSV file
                  <input
                    ref={csvFileInput}
                    type="file"
                    accept=".csv,text/csv"
                    className={styles.visuallyHidden}
                    disabled={busy !== ""}
                    onChange={(event) => void handleCsvFile(event.target.files?.[0])}
                  />
                </label>
                <button
                  type="button"
                  className={styles.primary}
                  disabled={!csvText.trim() || busy !== ""}
                  onClick={() => void stageSource({ mode: "csv" })}
                >
                  {busy === "reading" ? "Parsing CSV…" : hasInspectedColumns ? "Re-parse CSV" : "Stage CSV"}
                </button>
              </div>
            </div>
            {!hasInspectedColumns ? (
              <textarea
                className={styles.textarea}
                rows={4}
                value={csvText}
                placeholder={"Unit Type,Room,Finish / Item Name,Cost Code,SKU,Reference URL\nPenthouse,Kitchen,Kohler Purist Pull-Down Faucet,22-400,K-596-VS,https://..."}
                aria-label="Paste CSV content"
                onChange={(event) => setCsvText(event.target.value)}
              />
            ) : null}
          </div>
        )}

        {error ? (
          <p className={styles.notice} role="alert">
            {error}
          </p>
        ) : null}

        {hasInspectedColumns ? (
          <section className={styles.mapperSection} aria-label="Column mapping">
            <div className={styles.mapperSummaryBar}>
              <div className={styles.mapperSummaryText}>
                <span className={styles.label}>
                  {missingRequired.length > 0
                    ? `Map required columns (${missingRequired.map((f) => COLUMN_FIELD_LABELS[f].label).join(", ")})`
                    : "Column mapping"}
                </span>
                <span className={styles.help}>
                  Unit Type → <strong>{colTitle(appliedColumnMap.unitType) || "unmapped"}</strong> · Room →{" "}
                  <strong>{colTitle(appliedColumnMap.roomType) || "unmapped"}</strong> · Item Name →{" "}
                  <strong>{colTitle(appliedColumnMap.itemName) || "unmapped"}</strong>
                  {appliedColumnMap.costCode ? ` · Cost Code → ${colTitle(appliedColumnMap.costCode)}` : ""}
                  {appliedColumnMap.sku ? ` · SKU → ${colTitle(appliedColumnMap.sku)}` : ""}
                  {appliedColumnMap.reference ? ` · Ref URL → ${colTitle(appliedColumnMap.reference)}` : ""}
                </span>
              </div>
              <button
                type="button"
                className={styles.photoAction}
                onClick={() => setMapperExpanded((current) => !current)}
              >
                {mapperExpanded ? "Collapse mapping" : "Edit mapping"}
              </button>
            </div>

            {mapperExpanded ? (
              <div className={styles.mapperBody}>
                <div className={styles.mapperFieldsGrid}>
                  {COLUMN_FIELDS.map((field) => {
                    const required = WEB_REQUIRED_COLUMN_FIELDS.includes(field);
                    return (
                      <div key={field} className={styles.field}>
                        <label className={styles.label} htmlFor={`col-map-${field}`}>
                          {COLUMN_FIELD_LABELS[field].label}
                          {required ? " *" : ""}
                        </label>
                        <select
                          id={`col-map-${field}`}
                          className={styles.select}
                          value={columnMapDraft[field] ?? ""}
                          onChange={(event) => {
                            const nextVal = event.target.value;
                            setColumnMapDraft((current) => ({
                              ...current,
                              [field]: nextVal,
                            }));
                          }}
                        >
                          <option value="">
                            {required
                              ? "Select column…"
                              : field === "unitType"
                                ? "— Single residence (no unit column) —"
                                : "— Not mapped —"}
                          </option>
                          {columns.map((col) => (
                            <option key={col.key} value={col.key}>
                              {col.title}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}
                </div>

                {sampleRows.length > 0 ? (
                  <div className={styles.sampleTableWrap}>
                    <span className={styles.label}>Sample rows ({sampleRows.length})</span>
                    <table className={styles.sampleTable}>
                      <thead>
                        <tr>
                          {COLUMN_FIELDS.filter((field) => Boolean(columnMapDraft[field])).map((field) => (
                            <th key={field}>
                              {COLUMN_FIELD_LABELS[field].label}
                              <span className={styles.sampleColSub}>{colTitle(columnMapDraft[field])}</span>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {sampleRows.slice(0, 3).map((row, idx) => (
                          <tr key={idx}>
                            {COLUMN_FIELDS.filter((field) => Boolean(columnMapDraft[field])).map((field) => {
                              const colKey = columnMapDraft[field]!;
                              return <td key={field}>{row[colKey] || "—"}</td>;
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}

                <div className={styles.mapperActionsRow}>
                  <span className={styles.help}>
                    {draftMissingRequired.length > 0
                      ? `Select ${draftMissingRequired.map((f) => COLUMN_FIELD_LABELS[f].label).join(", ")} to stage boards.`
                      : "Saved with the project so future sheet refreshes reuse this exact column map."}
                  </span>
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={draftMissingRequired.length > 0 || busy !== ""}
                    onClick={applyColumnMapping}
                  >
                    {busy === "reading" ? "Applying…" : "Apply column mapping"}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {allRows && facets && basePreview && missingRequired.length === 0 ? (
          <div className={styles.importGrid}>
            <div className={styles.importFilters}>
              <div className={styles.field}>
                <label className={styles.label} htmlFor="import-project-name">
                  Project name
                </label>
                <input
                  id="import-project-name"
                  className={styles.input}
                  value={name}
                  placeholder="651 Belmont — Penthouse"
                  onChange={(event) => setName(event.target.value)}
                />
                <p className={styles.help}>
                  {source} · {scopedRows.length} of {allRows.length} rows in scope
                </p>
              </div>

              <div className={styles.field}>
                <div className={styles.filterFieldHead}>
                  <span className={styles.label}>Unit types ({facets.unitTypes.length})</span>
                  {unitTypes.length ? (
                    <button type="button" className={styles.inlineLink} onClick={() => setUnitTypes([])}>
                      All
                    </button>
                  ) : null}
                </div>
                <div className={styles.chips}>
                  {facets.unitTypes.map((facet) => (
                    <button
                      key={facet.value}
                      type="button"
                      className={styles.chip}
                      aria-pressed={unitTypes.includes(facet.value)}
                      onClick={() => setUnitTypes((current) => toggleValue(current, facet.value))}
                    >
                      {facet.value}
                      <span className={styles.chipCount}>{facet.rowCount}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.field}>
                <div className={styles.filterFieldHead}>
                  <span className={styles.label}>Rooms ({visibleRoomFacets.length})</span>
                  {rooms.length ? (
                    <button type="button" className={styles.inlineLink} onClick={() => setRooms([])}>
                      All
                    </button>
                  ) : null}
                </div>
                <div className={styles.chips}>
                  {visibleRoomFacets.map((facet) => (
                    <button
                      key={facet.value}
                      type="button"
                      className={styles.chip}
                      aria-pressed={rooms.includes(facet.value)}
                      onClick={() => setRooms((current) => toggleValue(current, facet.value))}
                    >
                      {facet.value}
                      <span className={styles.chipCount}>{facet.rowCount}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.field}>
                <div className={styles.filterFieldHead}>
                  <span className={styles.label}>Board kinds</span>
                  {collageTypes.length ? (
                    <button type="button" className={styles.inlineLink} onClick={() => setCollageTypes([])}>
                      All
                    </button>
                  ) : null}
                </div>
                <div className={styles.chips}>
                  {BOARD_KINDS.map((kind) => {
                    const count = summary.byType[kind] ?? 0;
                    if (!count && !collageTypes.includes(kind)) return null;
                    return (
                      <button
                        key={kind}
                        type="button"
                        className={styles.chip}
                        aria-pressed={collageTypes.includes(kind)}
                        onClick={() => setCollageTypes((current) => toggleValue(current, kind))}
                      >
                        {BOARD_KIND_LABELS[kind].replace(/ Collage| Palette/g, "")}
                        <span className={styles.chipCount}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={hideEmpty}
                  onChange={(event) => setHideEmpty(event.target.checked)}
                />
                <span className={styles.label}>Hide empty boards ({summary.empty})</span>
              </label>
            </div>

            <div className={styles.importProposals}>
              <div className={styles.importProposalHead}>
                <div>
                  <span className={styles.label}>
                    Proposed boards · {selectedBoards.length} selected of {shownBoards.length} shown
                  </span>
                  <p className={styles.help}>
                    {summary.viable} viable (2+ slots, pre-selected) · {summary.partial} partial (1 slot) ·{" "}
                    {summary.empty} empty
                  </p>
                </div>
                <div className={styles.importQuickActions}>
                  <button type="button" className={styles.photoAction} onClick={selectViableOnly}>
                    2+ slots only
                  </button>
                  <button type="button" className={styles.photoAction} onClick={selectAllShown}>
                    All shown
                  </button>
                  <button type="button" className={styles.photoAction} onClick={clearShown}>
                    None
                  </button>
                </div>
              </div>

              <input
                className={styles.input}
                value={search}
                placeholder="Search proposed boards by room, title, or item…"
                aria-label="Search proposed boards"
                onChange={(event) => setSearch(event.target.value)}
              />

              {shownBoards.length === 0 ? (
                <p className={styles.placeholder}>
                  No proposed boards match these filters. Turn off &ldquo;Hide empty boards&rdquo; or widen your
                  room/unit filters.
                </p>
              ) : (
                <ul className={styles.proposalList}>
                  {shownBoards.map((board) => {
                    const checked = !uncheckedIds.has(board.id);
                    const totalSlots = board.slots.length + board.unfilledSlots.length;
                    return (
                      <li key={board.id} className={styles.proposalItem}>
                        <label className={styles.proposalLabel}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleBoard(board.id)}
                          />
                          <span className={styles.proposalBody}>
                            <span className={styles.proposalTop}>
                              <span className={styles.proposalTitle}>
                                {board.unitType} · {board.roomLabel} · <strong>{board.kindLabel}</strong>
                              </span>
                              <span className={styles.proposalCount}>
                                {board.slots.length}
                                {totalSlots ? `/${totalSlots}` : ""} slots
                              </span>
                            </span>
                            {board.slots.length ? (
                              <span className={styles.proposalItems}>
                                {board.slots
                                  .slice(0, 4)
                                  .map((slot) => slot.name)
                                  .join(" · ")}
                                {board.slots.length > 4 ? ` +${board.slots.length - 4} more` : ""}
                              </span>
                            ) : (
                              <span className={styles.proposalItemsEmpty}>No rows matched any slot</span>
                            )}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        ) : !hasInspectedColumns && sourceMode === "smartsheet" ? (
          <div className={styles.importEmpty}>
            <div className={styles.sheetBrowserHead}>
              <span className={styles.label}>
                Your Smartsheets{availableSheets ? ` (${availableSheets.length})` : ""}
              </span>
              <button
                type="button"
                className={styles.photoAction}
                disabled={sheetsLoading || busy !== ""}
                onClick={() => void loadAvailableSheets()}
              >
                {sheetsLoading ? "Loading…" : "Refresh list"}
              </button>
            </div>

            {sheetsLoading && availableSheets === null ? (
              <p className={styles.help}>Loading sheets from Smartsheet…</p>
            ) : availableSheets && availableSheets.length > 0 ? (
              <>
                <input
                  className={styles.input}
                  value={sheetQuery}
                  placeholder="Filter your Smartsheets by name or ID…"
                  aria-label="Filter Smartsheets"
                  onChange={(event) => setSheetQuery(event.target.value)}
                />
                {filteredSheets.length === 0 ? (
                  <p className={styles.help}>No Smartsheets match &ldquo;{sheetQuery}&rdquo;.</p>
                ) : (
                  <ul className={styles.sheetBrowserList}>
                    {filteredSheets.slice(0, 60).map((sheet) => (
                      <li key={sheet.id} className={styles.sheetBrowserItem}>
                        <button
                          type="button"
                          className={styles.sheetBrowserButton}
                          disabled={busy !== ""}
                          onClick={() =>
                            void stageSource({
                              mode: "smartsheet",
                              overrideSheetId: sheet.id,
                              suggestedName: sheet.name,
                            })
                          }
                        >
                          <span className={styles.sheetBrowserName}>{sheet.name}</span>
                          <span className={styles.sheetBrowserMeta}>
                            {sheet.id}
                            {sheet.modifiedAt ? ` · updated ${formatSheetDate(sheet.modifiedAt)}` : ""}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : sheetsError ? (
              <div className={styles.sheetFallbackCallout}>
                <p className={styles.help}>Could not list Smartsheets automatically: {sheetsError}</p>
                <button
                  type="button"
                  className={styles.photoAction}
                  onClick={() => {
                    setSourceMode("csv");
                    setError("");
                  }}
                >
                  Switch to CSV Upload / Paste
                </button>
              </div>
            ) : (
              <p className={styles.help}>
                Enter the numeric Smartsheet ID from the sheet&rsquo;s Properties panel, or switch to CSV Upload / Paste
                to stage a finish schedule export directly.
              </p>
            )}
          </div>
        ) : null}

        <footer className={styles.importFoot}>
          <div className={styles.importFootLeft}>
            {basePreview && missingRequired.length === 0 ? (
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={autofillPhotos}
                  onChange={(event) => setAutofillPhotos(event.target.checked)}
                />
                <span className={styles.label}>
                  Autofill slot photos after import (sheet images and product links only: free, no web search)
                </span>
              </label>
            ) : null}
            <span className={styles.help}>
              {basePreview && missingRequired.length === 0
                ? `${basePreview.boards.length - selectedBoards.length} board(s) left out — created removed, restorable from Removed boards.`
                : "Nothing is stored until you create the project."}
            </span>
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={onClose} disabled={busy === "creating"}>
              Cancel
            </button>
            <button
              type="button"
              className={styles.primary}
              onClick={() => void createProject()}
              disabled={!basePreview || missingRequired.length > 0 || selectedBoards.length === 0 || busy !== ""}
            >
              {busy === "creating"
                ? "Creating project…"
                : `Create project (${selectedBoards.length} board${selectedBoards.length === 1 ? "" : "s"})`}
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
