"use client";

/**
 * Hands one Review Boards board to /generator or /workbench, so a person lands
 * in a ready-to-edit board with the board's selected photos, item details,
 * notes, art direction and (optionally) its picked render already in place,
 * instead of uploading every photo again.
 *
 * WHAT A HAND-OFF OVERWRITES
 * - Generator: the browser's saved Generator draft (IndexedDB
 *   `material-collager-drafts`, store `drafts`, key `current`) is REPLACED, and
 *   every other `blob:*` entry in that store — the previous draft's reference
 *   images — is deleted, exactly as the Generator's own save drops blobs the
 *   current board no longer uses. A Generator tab that is already open keeps
 *   its in-memory board and will overwrite the handed-off draft on its next
 *   autosave.
 * - Workbench: nothing that exists. A NEW named graph is created and made the
 *   active graph (localStorage `mc.workbench.activeGraphId`); the graph that
 *   was active stays saved under its own id, one switch away.
 *
 * Nothing here calls an image model. The Workbench graph's Collage Board node
 * is wired but not run, and the Generator draft is only restored: the first
 * render is the person's own press there, on `gpt-image-2.6-sunburst` like
 * every other render those pages make.
 *
 * The mapping is pure (buildGeneratorDraft / buildWorkbenchGraph, with keys,
 * time and the blob cache injected) so it is unit-tested in Node; the
 * IndexedDB, fetch and localStorage work sits in the two open* functions.
 */

import type { Edge } from "@xyflow/react";
import { putBlob } from "../components/workbench/blob-cache.ts";
import { defaultParams } from "../components/workbench/nodes/manifests.ts";
import { createGraph, deleteGraph, saveGraph } from "../components/workbench/persistence.ts";
import type {
  ImageOutputFormat,
  ImageOutputMimeType,
  NodeKind,
  NodeRun,
  ReferenceItem,
  WorkbenchNode,
  WorkbenchParams,
} from "../components/workbench/types.ts";
import { DEFAULT_VARIANTS } from "./autoboard/variants.ts";
import {
  COMPOSITIONS,
  DENSITIES,
  ITEM_PRESETS,
  LIGHTING_OPTIONS,
  QUALITIES,
  STYLING_OPTIONS,
  SUNBURST_BACKGROUNDS,
  slugify,
  type Background,
  type CollageItemInput,
  type CollageType,
  type Composition,
  type Density,
  type LightingOption,
  type Orientation,
  type OutputResolution,
  type Quality,
  type StylingOption,
} from "./collage.ts";
import { SUNBURST_QUALITIES, type SunburstBackground, type SunburstQuality } from "./sunburst.ts";

// These restate app/generator/page.tsx (DRAFT_DB_NAME, DRAFT_STORE_NAME,
// CURRENT_DRAFT_KEY, BLOB_KEY_PREFIX, makeDraft's `version: 2`) and
// app/components/workbench/WorkbenchApp.tsx (ACTIVE_GRAPH_ID_STORAGE_KEY)
// rather than importing them: a Next page module may export only its route's
// own names, and WorkbenchApp.tsx is JSX a Node test cannot load.
// tests/autoboard-review-handoff.test.mjs reads both sources to pin them.
export const GENERATOR_DRAFT_DB_NAME = "material-collager-drafts";
export const GENERATOR_DRAFT_STORE_NAME = "drafts";
export const GENERATOR_CURRENT_DRAFT_KEY = "current";
export const GENERATOR_BLOB_KEY_PREFIX = "blob:";
export const GENERATOR_DRAFT_VERSION = 2;
export const WORKBENCH_ACTIVE_GRAPH_KEY = "mc.workbench.activeGraphId";

// Every image a hand-off reads is one this app stored: a selected photo
// (`/api/autoboard/photos/<id>`) or a render (`/api/autoboard/renders/<id>/image`).
const HANDOFF_ASSET_PATH_PREFIX = "/api/autoboard/";

// The photo store only ever holds these (ALLOWED_UPLOAD_MIME and the sniffed
// ingest types in autoboard-photos.ts), and renders are PNG. Anything else is
// refused rather than handed to putBlob, which rejects SVG outright.
const RASTER_TYPES: Record<string, "image/png" | "image/jpeg" | "image/webp"> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/webp": "image/webp",
};

export type HandoffSlotInput = {
  slotId: string;
  role: string;
  name: string;
  brand: string;
  sku?: string;
  note?: string;
  photoUrls: string[];
};

export type HandoffRenderInput = {
  id: string;
  kind: string;
  variant: string;
  imageUrl: string;
};

export type BoardHandoffInput = {
  boardId: string;
  title: string;
  collageType: CollageType;
  instruction?: string;
  heroItemId?: string | null;
  quality?: string | null;
  background?: string | null;
  /**
   * The variant key ("A", "B", "C") whose art direction the Generator draft
   * takes. Unset means the layout render's variant, then the first default.
   */
  variant?: string | null;
  slots: HandoffSlotInput[];
  /** Approved/picked layout render for Generator's Layout Master or Workbench's initial output. */
  layoutRender?: HandoffRenderInput | null;
};

export type HandoffDeps = {
  createKey: (prefix: string) => string;
  now: () => number;
};

export type GeneratorDraftReference = {
  uiKey: string;
  fileKey: string;
  primary?: boolean;
  sourceUrl?: string;
  sourceLabel?: string;
  provenance?: "upload" | "investigation" | "sample";
};

export type GeneratorDraftItem = Omit<CollageItemInput, "imageKeys" | "imageNames"> & {
  uiKey: string;
  references: GeneratorDraftReference[];
};

// The Generator's StoredDraft ("split" format): metadata here, each image
// under its own `blob:<fileKey>` key.
export type GeneratorDraftRecord = {
  version: number;
  format: "split";
  collageType: CollageType;
  orientation: Orientation;
  quality: Quality;
  background: Background;
  outputResolution: OutputResolution;
  composition: Composition;
  density: Density;
  styling: StylingOption;
  lighting: LightingOption;
  heroItemId: string;
  outputFilename: string;
  layoutMaster?: { uiKey: string; name: string; fileKey: string };
  items: GeneratorDraftItem[];
  savedAt: number;
};

export type ArtDirection = {
  composition: Composition;
  density: Density;
  styling: StylingOption;
  lighting: LightingOption;
};

type OrderedSlot = {
  slotId: string;
  role: string;
  required: boolean;
  filled: HandoffSlotInput | null;
};

export function defaultHandoffDeps(): HandoffDeps {
  return {
    createKey: (prefix) => {
      const random =
        globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      return `${prefix}-${random}`;
    },
    now: () => Date.now(),
  };
}

/**
 * The same-origin path to fetch for one of the board's images, or a throw.
 * Only this app's own stored photos and renders qualify: a protocol-relative
 * `//host`, a backslash (which a browser reads as a slash), an absolute URL,
 * or a path that normalises outside `/api/autoboard/` is refused.
 */
export function handoffAssetPath(url: string, origin: string): string {
  const refused = new Error("Only project-stored reference images can be handed off.");
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) throw refused;
  let parsed: URL;
  let base: URL;
  try {
    base = new URL(origin);
    parsed = new URL(trimmed, base);
  } catch {
    throw refused;
  }
  if (parsed.origin !== base.origin || !parsed.pathname.startsWith(HANDOFF_ASSET_PATH_PREFIX)) throw refused;
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Every image the hand-off will read, de-duplicated, each checked by
 * handoffAssetPath. Runs before anything is fetched or written, so one bad
 * URL stops the whole hand-off with nothing changed.
 */
export function handoffAssets(input: BoardHandoffInput, origin: string): Array<{ url: string; path: string }> {
  const urls: string[] = [];
  for (const slot of input.slots) urls.push(...slot.photoUrls);
  if (input.layoutRender?.imageUrl) urls.push(input.layoutRender.imageUrl);
  const seen = new Set<string>();
  const assets: Array<{ url: string; path: string }> = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    assets.push({ url, path: handoffAssetPath(url, origin) });
  }
  return assets;
}

/** Reads every image first; a failed or unusable read throws before any write. */
export async function fetchHandoffAssets(
  input: BoardHandoffInput,
  options: { origin: string; fetchImpl: typeof fetch },
): Promise<Map<string, Blob>> {
  const blobs = new Map<string, Blob>();
  for (const { url, path } of handoffAssets(input, options.origin)) {
    const response = await options.fetchImpl(path, { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) {
      throw new Error(`Could not read reference image (${response.status}).`);
    }
    const blob = await response.blob();
    if (!blob.size) {
      throw new Error("Reference image came back empty.");
    }
    const type = RASTER_TYPES[blob.type.split(";")[0].trim().toLowerCase()];
    if (!type) {
      throw new Error("A reference image is not a PNG, JPEG or WebP, so it cannot be handed off.");
    }
    blobs.set(url, blob.type === type ? blob : new Blob([blob], { type }));
  }
  return blobs;
}

function blobFor(blobs: ReadonlyMap<string, Blob>, url: string): Blob {
  const blob = blobs.get(url);
  if (!blob) throw new Error("A reference image was not read before the hand-off.");
  return blob;
}

function extensionForMime(mimeType: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

function assetFile(blob: Blob, baseName: string): File {
  const mimeType = blob.type || "image/png";
  return new File([blob], `${slugify(baseName)}.${extensionForMime(mimeType)}`, { type: mimeType });
}

function pick<T extends string>(allowed: readonly T[], value: string | null | undefined, fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/**
 * The Generator art direction for a hand-off: the chosen variant's, which by
 * the standing rule is always materials_only styling and soft_daylight
 * lighting (DEFAULT_VARIANTS in app/lib/autoboard/variants.ts).
 */
export function handoffArtDirection(input: Pick<BoardHandoffInput, "variant" | "layoutRender">): ArtDirection {
  const key = input.variant?.trim() || input.layoutRender?.variant?.trim() || "";
  const variant = DEFAULT_VARIANTS.find((entry) => entry.key === key) ?? DEFAULT_VARIANTS[0];
  return {
    composition: pick(COMPOSITIONS, variant.composition, "editorial"),
    density: pick(DENSITIES, variant.density, "balanced"),
    styling: pick(STYLING_OPTIONS, variant.styling, "materials_only"),
    lighting: pick(LIGHTING_OPTIONS, variant.lighting, "soft_daylight"),
  };
}

// The board type's preset slots in preset order (empty ones too, so the
// Generator shows the board it knows), then any slot the board has that the
// preset does not (lighting fixtures, custom slots).
function orderedSlotsForBoard(collageType: CollageType, slots: HandoffSlotInput[]): OrderedSlot[] {
  const presets = ITEM_PRESETS[collageType] ?? [];
  const byId = new Map(slots.map((slot) => [slot.slotId, slot]));
  const seen = new Set<string>();
  const merged: OrderedSlot[] = [];

  for (const preset of presets) {
    const filled = byId.get(preset.id) ?? null;
    seen.add(preset.id);
    merged.push({
      slotId: preset.id,
      role: filled?.role || preset.role,
      required: Boolean(preset.required),
      filled,
    });
  }

  for (const extra of slots) {
    if (seen.has(extra.slotId)) continue;
    seen.add(extra.slotId);
    merged.push({
      slotId: extra.slotId,
      role: extra.role || extra.slotId.replace(/_/g, " "),
      required: true,
      filled: extra,
    });
  }

  return merged;
}

function mergeInstructionIntoNotes(itemNotes: string | undefined, sku: string | undefined, instruction?: string): string {
  const parts: string[] = [];
  if (sku?.trim()) parts.push(`SKU: ${sku.trim()}`);
  if (itemNotes?.trim()) parts.push(itemNotes.trim());
  if (instruction?.trim()) parts.push(`Board direction: ${instruction.trim()}`);
  return parts.join(" · ");
}

/**
 * The Generator draft record and its image files (keyed by fileKey, without
 * the `blob:` prefix), from images already read. Pure apart from the injected
 * keys and clock.
 */
export function buildGeneratorDraft(
  input: BoardHandoffInput,
  blobs: ReadonlyMap<string, Blob>,
  deps: HandoffDeps,
): { draft: GeneratorDraftRecord; files: Map<string, File> } {
  const ordered = orderedSlotsForBoard(input.collageType, input.slots);
  const files = new Map<string, File>();
  const instruction = input.instruction?.trim() || "";
  let attachedInstruction = false;

  const items: GeneratorDraftItem[] = [];
  for (const entry of ordered) {
    const slot = entry.filled;
    const references: GeneratorDraftReference[] = [];
    if (slot) {
      slot.photoUrls.forEach((url, index) => {
        // The Generator keys a reference's blob by its uiKey (writeSavedDraft).
        const uiKey = deps.createKey("ref");
        files.set(uiKey, assetFile(blobFor(blobs, url), `${slot.slotId}-${slot.name || slot.role}-${index + 1}`));
        references.push({
          uiKey,
          fileKey: uiKey,
          primary: index === 0,
          provenance: "upload",
          sourceLabel: slot.brand || slot.name || slot.role,
        });
      });
    }

    const attachBoardInstruction =
      Boolean(instruction) &&
      !attachedInstruction &&
      references.length > 0 &&
      (!input.heroItemId || entry.slotId === input.heroItemId);
    if (attachBoardInstruction) attachedInstruction = true;

    items.push({
      id: entry.slotId,
      uiKey: deps.createKey("slot"),
      role: entry.role,
      brand: slot?.brand ?? "",
      name: slot?.name ?? "",
      finish: "",
      notes: mergeInstructionIntoNotes(slot?.note, slot?.sku, attachBoardInstruction ? instruction : undefined),
      // Mark unfilled preset slots optional on handoff so partial Review Boards
      // remain immediately renderable in Generator without blocking validation.
      required: references.length > 0,
      references,
    });
  }

  if (instruction && !attachedInstruction && items.length > 0) {
    const firstWithRef = items.find((item) => item.references.length > 0) ?? items[0];
    firstWithRef.notes = mergeInstructionIntoNotes(firstWithRef.notes, undefined, instruction);
  }

  let layoutMaster: GeneratorDraftRecord["layoutMaster"];
  if (input.layoutRender?.imageUrl) {
    const layoutFile = assetFile(blobFor(blobs, input.layoutRender.imageUrl), `${input.boardId}-layout-master`);
    const uiKey = deps.createKey("layout");
    // Namespaced like the Generator's own layout master key.
    const fileKey = `layout-${uiKey}`;
    files.set(fileKey, layoutFile);
    layoutMaster = { uiKey, name: layoutFile.name, fileKey };
  }

  const draft: GeneratorDraftRecord = {
    version: GENERATOR_DRAFT_VERSION,
    format: "split",
    collageType: input.collageType,
    orientation: "default",
    quality: pick(QUALITIES, input.quality, "high"),
    background: pick(SUNBURST_BACKGROUNDS, input.background, "opaque"),
    outputResolution: "studio",
    ...handoffArtDirection(input),
    heroItemId: input.heroItemId ?? "",
    outputFilename: `${slugify(input.title || input.boardId)}.png`,
    ...(layoutMaster ? { layoutMaster } : {}),
    items,
    savedAt: deps.now(),
  };
  return { draft, files };
}

function openGeneratorDraftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(GENERATOR_DRAFT_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(GENERATOR_DRAFT_STORE_NAME)) {
        db.createObjectStore(GENERATOR_DRAFT_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open Generator draft storage."));
  });
}

// One transaction: the record, its blobs, and the removal of every other
// blob, so a failure leaves the previous draft whole.
async function writeGeneratorDraft(draft: GeneratorDraftRecord, files: ReadonlyMap<string, File>): Promise<void> {
  const db = await openGeneratorDraftDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(GENERATOR_DRAFT_STORE_NAME, "readwrite");
    const store = transaction.objectStore(GENERATOR_DRAFT_STORE_NAME);
    store.put(draft, GENERATOR_CURRENT_DRAFT_KEY);
    const keysRequest = store.getAllKeys();
    keysRequest.onsuccess = () => {
      const existing = (keysRequest.result as IDBValidKey[]).map(String);
      const needed = new Set<string>();
      for (const [fileKey, file] of files) {
        const storageKey = `${GENERATOR_BLOB_KEY_PREFIX}${fileKey}`;
        needed.add(storageKey);
        store.put(file, storageKey);
      }
      for (const key of existing) {
        if (key.startsWith(GENERATOR_BLOB_KEY_PREFIX) && !needed.has(key)) {
          store.delete(key);
        }
      }
    };
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("Could not write Generator draft."));
    };
  });
}

/**
 * Replaces the Generator's saved draft with this board (see the header for
 * what that overwrites) and returns `"/generator"`, where it is restored on
 * load. Every image is read before anything is written.
 */
export async function openBoardInGenerator(input: BoardHandoffInput): Promise<string> {
  const blobs = await fetchHandoffAssets(input, { origin: window.location.origin, fetchImpl: fetch });
  const { draft, files } = buildGeneratorDraft(input, blobs, defaultHandoffDeps());
  await writeGeneratorDraft(draft, files);
  return "/generator";
}

function makeWorkbenchNode(
  id: string,
  kind: NodeKind,
  position: { x: number; y: number },
  overrides: Partial<WorkbenchParams> = {},
  runs: NodeRun[] = [],
): WorkbenchNode {
  return {
    id,
    type: kind,
    position,
    data: {
      kind,
      params: { ...defaultParams(kind), ...overrides },
      status: runs.length > 0 ? "done" : "idle",
      runs,
      activeRun: 0,
    },
  };
}

function workbenchQuality(raw: string | null | undefined): SunburstQuality | undefined {
  return raw && (SUNBURST_QUALITIES as readonly string[]).includes(raw) ? (raw as SunburstQuality) : undefined;
}

function workbenchBackground(raw: string | null | undefined): SunburstBackground {
  return raw === "transparent" ? "transparent" : "opaque";
}

function imageFormatFor(mimeType: string): { mimeType: ImageOutputMimeType; outputFormat: ImageOutputFormat } {
  if (mimeType === "image/jpeg") return { mimeType, outputFormat: "jpeg" };
  if (mimeType === "image/webp") return { mimeType, outputFormat: "webp" };
  return { mimeType: "image/png", outputFormat: "png" };
}

/**
 * The Workbench graph for a hand-off: References -> Collage Board ->
 * Export / Download, plus a Note holding the board instruction. `cacheBlob`
 * is the Workbench blob cache's putBlob in the browser; it returns the
 * object URL an image value shows. Pure apart from the injected deps.
 *
 * Blob keys start with their node's id (`<nodeId>:...`), the ownership rule
 * export-import.ts enforces, so an exported graph keeps its images.
 */
export function buildWorkbenchGraph(
  input: BoardHandoffInput,
  blobs: ReadonlyMap<string, Blob>,
  deps: HandoffDeps & { cacheBlob: (key: string, blob: Blob) => string },
): { name: string; nodes: WorkbenchNode[]; edges: Edge[] } {
  const name = input.title?.trim() || "Review Board";
  const ordered = orderedSlotsForBoard(input.collageType, input.slots);

  const referencesNodeId = deps.createKey("references");
  const referenceItems: ReferenceItem[] = [];
  for (const entry of ordered) {
    const slot = entry.filled;
    const imageKeys: string[] = [];
    if (slot) {
      slot.photoUrls.forEach((url, index) => {
        const cacheKey = `${referencesNodeId}:ref:${entry.slotId}:handoff-${index}`;
        deps.cacheBlob(cacheKey, blobFor(blobs, url));
        imageKeys.push(cacheKey);
      });
    }
    referenceItems.push({
      id: entry.slotId,
      role: entry.role,
      brand: slot?.brand || undefined,
      name: slot?.name || undefined,
      notes: mergeInstructionIntoNotes(slot?.note, slot?.sku) || undefined,
      required: imageKeys.length > 0,
      imageKeys,
    });
  }

  const at = deps.now();
  const referenceRuns: NodeRun[] = referenceItems.some((item) => item.imageKeys.length > 0)
    ? [
        {
          runId: deps.createKey("run"),
          signature: `handoff:${at}`,
          at,
          values: [[{ kind: "references", items: referenceItems, order: referenceItems.map((item) => item.id) }]],
        },
      ]
    : [];
  const referencesNode = makeWorkbenchNode(
    referencesNodeId,
    "references",
    { x: 0, y: 0 },
    { referenceItems },
    referenceRuns,
  );

  const boardNodeId = deps.createKey("collageBoard");
  let boardRuns: NodeRun[] = [];
  if (input.layoutRender?.imageUrl) {
    const renderBlob = blobFor(blobs, input.layoutRender.imageUrl);
    const cacheKey = `${boardNodeId}:handoff:${input.layoutRender.id}`;
    const url = deps.cacheBlob(cacheKey, renderBlob);
    boardRuns = [
      {
        runId: deps.createKey("run"),
        signature: `handoff-render:${input.layoutRender.id}`,
        at,
        values: [
          [
            {
              kind: "image",
              url,
              cacheKey,
              ...imageFormatFor(renderBlob.type),
              background: workbenchBackground(input.background),
              provenance: `review-board:${input.layoutRender.kind}-${input.layoutRender.variant}`,
            },
          ],
        ],
      },
    ];
  }

  const quality = workbenchQuality(input.quality);
  const boardNode = makeWorkbenchNode(
    boardNodeId,
    "collageBoard",
    { x: 380, y: 40 },
    {
      collageType: input.collageType,
      orientation: "default",
      outputResolution: "studio",
      // Unset keeps the Collage Board node's own default.
      ...(quality ? { quality } : {}),
    },
    boardRuns,
  );

  const exportNode = makeWorkbenchNode(deps.createKey("exportDownload"), "exportDownload", { x: 760, y: 40 }, {
    exportFormat: "png",
  });

  const nodes: WorkbenchNode[] = [referencesNode, boardNode, exportNode];
  const instruction = input.instruction?.trim();
  if (instruction) {
    nodes.push(
      makeWorkbenchNode(deps.createKey("note"), "note", { x: 380, y: -150 }, {
        text: `Board instruction (${name}):\n${instruction}`,
      }),
    );
  }

  const edges: Edge[] = [
    {
      id: deps.createKey("edge"),
      source: referencesNode.id,
      sourceHandle: "references",
      target: boardNode.id,
      targetHandle: "items",
    },
    {
      id: deps.createKey("edge"),
      source: boardNode.id,
      sourceHandle: "image",
      target: exportNode.id,
      targetHandle: "image",
    },
  ];

  return { name, nodes, edges };
}

/**
 * Creates a new named Workbench graph for this board, makes it the active
 * graph, and returns `"/workbench"`. No existing graph is changed. Every image
 * is read before the graph is created, and a graph whose save fails is
 * deleted again rather than left behind empty.
 */
export async function openBoardInWorkbench(input: BoardHandoffInput): Promise<string> {
  const blobs = await fetchHandoffAssets(input, { origin: window.location.origin, fetchImpl: fetch });
  const { name, nodes, edges } = buildWorkbenchGraph(input, blobs, { ...defaultHandoffDeps(), cacheBlob: putBlob });
  const graphId = await createGraph(name);
  try {
    await saveGraph(graphId, nodes, edges);
  } catch (error) {
    await deleteGraph(graphId).catch(() => undefined);
    throw error;
  }
  window.localStorage.setItem(WORKBENCH_ACTIVE_GRAPH_KEY, graphId);
  return "/workbench";
}
