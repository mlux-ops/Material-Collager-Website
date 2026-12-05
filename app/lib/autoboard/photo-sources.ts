// Where a reference photo can come from, and what is safe to fetch.
//
// The sheet's reference column holds a PRODUCT PAGE far more often than an
// image: "https://www.fergusonhome.com/thermador-mc30wp/s1655894" is a page, and
// storing its HTML as a photo would be a silent corruption. So a reference is
// resolved in two steps — fetch it, and if what comes back is a page rather than
// an image, read the images the page declares about itself.
//
// Pure and network-free on purpose: the guard and the extractor are where the
// mistakes are, and both are testable without touching the internet.

export const MAX_DISCOVERED_IMAGES = 6;

// Hosts that must never be fetched server-side. A Worker's fetch reaches the
// public internet, so a URL pasted into a sheet is untrusted input: without this
// guard, "http://169.254.169.254/latest/meta-data/" is a request this service
// makes on the attacker's behalf, from inside the perimeter.
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
  "metadata.google.internal",
  "metadata.goog",
]);

const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".localhost"];

// Literal IPv4 in a range that is not routable on the public internet. Names
// that RESOLVE into these ranges are not caught here — that needs resolution the
// fetch itself performs — which is why the scheme is also pinned to https and
// redirects are re-checked by the caller.
function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b] = octets;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true; // link-local, incl. the cloud metadata endpoint
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  return false;
}

/**
 * Validates a URL the service is about to fetch on a person's behalf.
 * Throws with a message meant to be shown, rather than returning null, because
 * every caller has to stop here anyway.
 */
export function assertFetchableUrl(raw: unknown): URL {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("Give a URL to fetch the photo from.");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`"${text.slice(0, 120)}" is not a URL.`);
  }

  // https only. http is not merely insecure here: it is the scheme most
  // internal services answer on, and file:/data: would read the host.
  if (url.protocol !== "https:") {
    throw new Error(`Only https URLs can be fetched; got "${url.protocol}".`);
  }

  // A single trailing dot (or its percent-encoded form, "%2e") is a no-op in
  // DNS — "localhost." and "localhost" name the same host — but the URL
  // parser keeps it, so every literal-hostname and suffix check below would
  // miss it without stripping exactly one. An empty label is never a valid
  // DNS name, so one left after stripping that single dot — or anywhere else
  // in the hostname — is refused outright.
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname.split(".").includes("")) {
    throw new Error(`"${hostname}" is not a public host.`);
  }
  if (BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new Error(`"${hostname}" is not a public host.`);
  }
  if (hostname.startsWith("[")) throw new Error(`"${hostname}" is not a public host.`); // IPv6 literal
  if (isPrivateIpv4(hostname)) throw new Error(`"${hostname}" is a private address.`);

  return url;
}

const IMAGE_CONTENT_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);

export function isImageContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  return IMAGE_CONTENT_TYPES.has(contentType.split(";")[0].trim().toLowerCase());
}

// Attribute order varies by site, so each meta tag is matched whole and its
// content pulled out separately rather than assuming property-then-content.
const META_TAG = /<meta\b[^>]*>/gi;
const LINK_TAG = /<link\b[^>]*>/gi;
const ATTR = (name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");

function attribute(tag: string, name: string): string | null {
  const match = ATTR(name).exec(tag);
  if (!match) return null;
  return (match[2] ?? match[3] ?? match[4] ?? "").trim();
}

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

/**
 * The images a page declares about itself: Open Graph first, then Twitter's
 * card, then `link rel="image_src"`, then the `image` of the page's schema.org
 * JSON-LD (a product's structured data, which a page with no social tags often
 * still carries).
 *
 * Deliberately NOT every `<img>` on the page — that is navigation chrome, badges
 * and tracking pixels, and the whole point of this step is to hand back a small
 * set worth a person's attention. A product page's og:image is its hero shot.
 */
export function extractImageUrls(html: string, baseUrl: string): string[] {
  const found: string[] = [];
  const push = (value: string | null) => {
    // Only the first MAX_DISCOVERED_IMAGES are ever returned, so stop there.
    if (found.length >= MAX_DISCOVERED_IMAGES) return;
    if (!value) return;
    // A URL reference never contains raw whitespace. Without this, a junk
    // value like "product image coming soon" resolves against the page as a
    // relative path and arrives in the grid as a real-looking candidate.
    if (/\s/.test(value.trim()) || !value.trim()) return;
    let absolute: string;
    try {
      absolute = new URL(decodeEntities(value), baseUrl).toString();
    } catch {
      return;
    }
    try {
      assertFetchableUrl(absolute);
    } catch {
      return; // a page pointing at a private host is not a candidate
    }
    if (!found.includes(absolute)) found.push(absolute);
  };

  const metas = (html.match(META_TAG) ?? []).map((tag) => ({
    key: (attribute(tag, "property") ?? attribute(tag, "name") ?? "").toLowerCase(),
    content: attribute(tag, "content"),
  }));

  // By declaration, not by document order. og:image is the image a page names
  // as ITSELF — a product page's hero shot — while twitter:image is often a
  // cropped card and image_src is a legacy fallback. Taking them in source
  // order would put whichever the page happened to emit first at the top of a
  // person's review grid.
  for (const key of ["og:image", "og:image:url", "og:image:secure_url"]) {
    for (const meta of metas) if (meta.key === key) push(meta.content);
  }
  for (const key of ["twitter:image", "twitter:image:src"]) {
    for (const meta of metas) if (meta.key === key) push(meta.content);
  }
  for (const tag of html.match(LINK_TAG) ?? []) {
    if ((attribute(tag, "rel") ?? "").toLowerCase() === "image_src") push(attribute(tag, "href"));
  }
  // JSON-LD last, so a page that declares itself any of the ways above offers
  // exactly what it did before JSON-LD was read, with JSON-LD only filling the
  // grid out. Each value goes through the same push — whitespace refusal,
  // resolution against the page, the fetchability guard, de-duplication — as a
  // meta tag's.
  if (found.length < MAX_DISCOVERED_IMAGES) {
    for (const url of extractJsonLdImages(html)) push(url);
  }

  return found.slice(0, MAX_DISCOVERED_IMAGES);
}

// A vendor page is untrusted input, so reading its JSON-LD costs a bounded
// amount of work and never throws: a bounded number of blocks, each bounded in
// size, walked to a bounded depth over a bounded number of nodes, keeping a
// bounded number of raw candidates (more than MAX_DISCOVERED_IMAGES, since some
// will be duplicates or refused by the guard).
const MAX_JSON_LD_BLOCKS = 20;
const MAX_JSON_LD_CHARS = 200_000;
const MAX_JSON_LD_DEPTH = 16;
const MAX_JSON_LD_NODES = 5_000;
const MAX_JSON_LD_CANDIDATES = MAX_DISCOVERED_IMAGES * 4;

function extractJsonLdImages(html: string): string[] {
  const candidates: string[] = [];
  const budget = { nodes: MAX_JSON_LD_NODES };
  for (const block of jsonLdBlocks(html)) {
    if (candidates.length >= MAX_JSON_LD_CANDIDATES || budget.nodes <= 0) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch {
      continue; // a malformed block on a vendor page is skipped, not fatal
    }
    collectJsonLdImages(parsed, candidates, budget, 0);
  }
  return candidates;
}

// The bodies of a page's `<script type="application/ld+json">` blocks, found by
// indexOf rather than a regex: every step moves forward, so a page full of
// unterminated script tags costs one pass over the text, not one per tag.
function jsonLdBlocks(html: string): string[] {
  // ASCII letters only, so every index in `lower` is the same index in `html`:
  // a full toLowerCase() lengthens some characters ("İ" becomes two), and the
  // slices below would then land in the wrong place.
  const lower = html.replace(/[A-Z]+/g, (run) => run.toLowerCase());
  const blocks: string[] = [];
  let from = 0;
  while (blocks.length < MAX_JSON_LD_BLOCKS) {
    const open = lower.indexOf("<script", from);
    if (open === -1) break;
    const tagEnd = lower.indexOf(">", open);
    if (tagEnd === -1) break;
    const close = lower.indexOf("</script", tagEnd);
    if (close === -1) break;
    from = close + "</script".length;
    const type = attribute(html.slice(open, tagEnd + 1), "type");
    if ((type ?? "").trim().toLowerCase() !== "application/ld+json") continue;
    const body = html.slice(tagEnd + 1, close).trim();
    if (body && body.length <= MAX_JSON_LD_CHARS) blocks.push(body);
  }
  return blocks;
}

// Every `image` in a JSON-LD tree: a URL string, an ImageObject (contentUrl,
// else url), or an array of either — at any depth, since a product usually sits
// inside an @graph or an offer.
function collectJsonLdImages(node: unknown, out: string[], budget: { nodes: number }, depth: number): void {
  if (out.length >= MAX_JSON_LD_CANDIDATES || budget.nodes <= 0 || depth > MAX_JSON_LD_DEPTH) return;
  if (!node || typeof node !== "object") return;
  budget.nodes -= 1;
  if (Array.isArray(node)) {
    for (const entry of node) {
      if (out.length >= MAX_JSON_LD_CANDIDATES || budget.nodes <= 0) return;
      collectJsonLdImages(entry, out, budget, depth + 1);
    }
    return;
  }
  const record = node as Record<string, unknown>;
  const take = (value: unknown) => {
    if (out.length >= MAX_JSON_LD_CANDIDATES) return;
    if (typeof value === "string") {
      out.push(value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const image = value as Record<string, unknown>;
      if (typeof image.contentUrl === "string") out.push(image.contentUrl);
      else if (typeof image.url === "string") out.push(image.url);
    }
  };
  if (Array.isArray(record.image)) {
    for (const entry of record.image) {
      if (out.length >= MAX_JSON_LD_CANDIDATES) break;
      take(entry);
    }
  } else {
    take(record.image);
  }
  for (const key of Object.keys(record)) {
    if (out.length >= MAX_JSON_LD_CANDIDATES || budget.nodes <= 0) return;
    if (key !== "image") collectJsonLdImages(record[key], out, budget, depth + 1);
  }
}

// A reference photo below this on either edge is too small to hold up as a
// generation reference. Matches the CLI's annotateReferenceMeta thresholds, so
// both sides flag the same photos — and like the CLI, it is a flag, never an
// exclusion: the person decides.
export const MIN_REFERENCE_EDGE = 600;

export function isLowResolution(width: number, height: number): boolean {
  return Math.min(width, height) < MIN_REFERENCE_EDGE || Math.max(width, height) < MIN_REFERENCE_EDGE;
}
