// Guards on repository configuration that a wholesale copy of an externally
// developed tree would silently change. The Review Boards port came from such
// a copy, which differed from this repository in exactly these places:
//
// - three route files under URL-encoded directory names
//   (app/api/autoboard/projects/%5Bid%5D/...). The router reads "[id]"; a
//   "%5Bid%5D" directory is a dead duplicate of a real route, and editing it
//   changes nothing that runs.
// - `npm run dev` bound to 0.0.0.0. Local dev serves the whole app, keys
//   included, so it stays on the loopback default.
// - blank CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD in wrangler.jsonc. Those are the
//   deployed Worker's Access gate (worker/access.ts); blank, the Worker serves
//   anyone who reaches workers.dev. Local dev blanks them in the git-ignored
//   .dev.vars, never here.
// - keep_vars: without it, every deploy deletes the Text variables set in the
//   Cloudflare dashboard (CLAUDE.md, Gotchas).
//
// The Access values are read, never printed: no assertion here compares or
// echoes them.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Plain filesystem paths, not URLs: a URL would decode "%5B" to "[" and look
// for the real route instead of its encoded copy.
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const at = (relative) => path.join(ROOT, ...relative.split("/"));
const readText = (relative) => readFileSync(at(relative), "utf8");

// JSONC to JSON: drops // and /* */ comments and trailing commas outside
// strings, so a comment that happens to contain a quote cannot unbalance it.
function parseJsonc(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end + 1;
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (char === ",") {
      let next = index + 1;
      while (/\s/.test(text[next] ?? "")) next += 1;
      if (text[next] !== "}" && text[next] !== "]") out += char;
      index += 1;
    } else {
      out += char;
      index += 1;
    }
  }
  return JSON.parse(out);
}

const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;

function accessGateProblems(config) {
  const problems = [];
  if (!nonEmptyString(config?.vars?.CF_ACCESS_TEAM_DOMAIN)) problems.push("vars.CF_ACCESS_TEAM_DOMAIN is missing or blank");
  if (!nonEmptyString(config?.vars?.CF_ACCESS_AUD)) problems.push("vars.CF_ACCESS_AUD is missing or blank");
  if (config?.keep_vars !== true) problems.push("keep_vars is not true");
  return problems;
}

// Every file or directory under `base` (an absolute path) whose name holds a
// percent-escape, as paths relative to `base`.
function encodedPathsUnder(base) {
  const found = [];
  const visit = (relative) => {
    for (const entry of readdirSync(path.join(base, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (/%[0-9A-Fa-f]{2}/.test(entry.name)) found.push(child);
      if (entry.isDirectory()) visit(child);
    }
  };
  visit("");
  return found;
}

test("the percent-escape scan finds an encoded route directory", (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "config-guards-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(path.join(base, "projects", "%5Bid%5D"), { recursive: true });
  writeFileSync(path.join(base, "projects", "%5Bid%5D", "route.ts"), "");
  mkdirSync(path.join(base, "projects", "[id]"), { recursive: true });
  assert.deepEqual(encodedPathsUnder(base), ["projects/%5Bid%5D"]);
});

test("the URL-encoded copies of the autoboard routes do not exist", () => {
  for (const debris of [
    "app/api/autoboard/projects/%5Bid%5D/boards/%5BboardId%5D/renders/route.ts",
    "app/api/autoboard/projects/%5Bid%5D/route.ts",
    "app/api/autoboard/projects/%5Bid%5D/rows/%5BrowId%5D/route.ts",
  ]) {
    assert.equal(existsSync(at(debris)), false, `${debris} exists`);
  }
  // Nor any other percent-encoded name under app/.
  assert.deepEqual(encodedPathsUnder(at("app")), []);
  // The real routes they shadowed are where the router looks.
  for (const route of [
    "app/api/autoboard/projects/[id]/boards/[boardId]/renders/route.ts",
    "app/api/autoboard/projects/[id]/route.ts",
    "app/api/autoboard/projects/[id]/rows/[rowId]/route.ts",
  ]) {
    assert.equal(existsSync(at(route)), true, `${route} is missing`);
  }
});

test("npm run dev is plain vinext dev, on the loopback default", () => {
  const pkg = JSON.parse(readText("package.json"));
  assert.equal(pkg.scripts.dev, "vinext dev");
});

test("wrangler.jsonc keeps the Access gate set and the dashboard variables kept", () => {
  const config = parseJsonc(readText("wrangler.jsonc"));
  // A boolean, so a failure prints the fixed messages and never the values.
  const problems = accessGateProblems(config);
  assert.ok(problems.length === 0, `wrangler.jsonc: ${problems.join("; ")}`);
  // The checker itself catches each way the incoming copy differed.
  assert.equal(accessGateProblems({ ...config, vars: { ...config.vars, CF_ACCESS_AUD: "" } }).length, 1);
  assert.equal(accessGateProblems({ ...config, vars: { ...config.vars, CF_ACCESS_TEAM_DOMAIN: "  " } }).length, 1);
  assert.equal(accessGateProblems({ ...config, vars: {} }).length, 2);
  assert.equal(accessGateProblems({ ...config, keep_vars: false }).length, 1);
});

test("the JSONC reader keeps strings whole and drops comments and trailing commas", () => {
  assert.deepEqual(
    parseJsonc('{\n  // a "quoted" comment\n  "url": "https://x.example/a//b", /* block, with a comma */\n  "list": [1, 2,],\n  "esc": "a\\"//b",\n}'),
    { url: "https://x.example/a//b", list: [1, 2], esc: 'a"//b' },
  );
});
