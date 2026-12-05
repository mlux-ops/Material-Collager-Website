// Source-level guards for the Review Boards components
// (app/components/review-boards/*.tsx) and their stylesheet: the rules that live
// in .tsx files, which node --test cannot render, and that would regress
// silently. Each guard is a pure checker over source text, run on the real
// file and then on a mutated copy, so a guard that stops finding what it
// checks fails instead of passing vacuously.
//
// The checkers read the TypeScript AST (the `typescript` devDependency, the
// compiler `npm run typecheck` runs) rather than grepping: JSX text, template
// literals and comments make a text scan unreliable, and a comment that names
// a rule must not satisfy it.
//
// The rules, and why:
// - A paid call (a board render, or a web search) is never sent with an abort
//   signal. Aborting a request does not stop the image API from finishing and
//   billing it, and an accepted, billed render would go unrecorded. Stop only
//   keeps new requests from starting.
// - Every render POST awaits flushBoardSaves for that board first, in the same
//   function, and a failed save stops it: the route builds the prompt from
//   what D1 holds, so an unsaved edit would be missing from a paid render.
// - A render POST sends no input_fidelity (the image API refuses it) and no
//   background (the board's saved state decides it, server-side).
// - The import dialog's photo autofill is free: the paid web-search tier runs
//   only from its own cost-stating confirm.
// - BoardWorkflow keeps the stage pieces it had before the port.
// - The stylesheet stays on the live type scale (CLAUDE.md).

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const DIR = new URL("../app/components/review-boards/", import.meta.url);
const read = (name) => readFileSync(new URL(name, DIR), "utf8");
const COMPONENTS = readdirSync(DIR).filter((name) => name.endsWith(".tsx")).sort();
const SOURCES = Object.fromEntries(COMPONENTS.map((name) => [name, read(name)]));

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

// Parsed once per distinct text: the checkers only read the trees.
const parsed = new Map();
function parse(name, text) {
  const key = `${name}\0${text}`;
  if (!parsed.has(key)) parsed.set(key, ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return parsed.get(key);
}

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function nodesOf(root, predicate) {
  const found = [];
  walk(root, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

const isFunctionLike = (node) =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);

function enclosingFunction(node) {
  let current = node.parent;
  while (current && !isFunctionLike(current)) current = current.parent;
  return current;
}

const callsTo = (root, name) =>
  nodesOf(root, (node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name);

function propertyName(property) {
  const name = property.name;
  if (!name) return "";
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return name.getText();
}

function property(object, name) {
  if (!object || !ts.isObjectLiteralExpression(object)) return undefined;
  return object.properties.find(
    (entry) => (ts.isPropertyAssignment(entry) || ts.isShorthandPropertyAssignment(entry)) && propertyName(entry) === name,
  );
}

const literalText = (node) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;

function unwrap(node) {
  let current = node;
  while (current && ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

const where = (source, node) => `${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

// The request helpers the components call: fetch itself and the small
// fetch wrappers each file defines.
const REQUEST_FUNCTIONS = new Set(["fetch", "api", "requestJson"]);

function requestSites(source) {
  return nodesOf(
    source,
    (node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && REQUEST_FUNCTIONS.has(node.expression.text),
  ).map((call) => {
    const [url, init] = call.arguments;
    return { source, call, urlText: url ? url.getText() : "", init, method: literalText(property(init, "method")?.initializer) };
  });
}

// A board render: POST /api/autoboard/projects/:id/boards/:boardId/renders. The
// project-wide GET of /projects/:id/renders and the PATCH/DELETE of
// /renders/:renderId are not renders.
const RENDER_URL = /\/boards\/\$\{[^}]*\}\/renders`$/;
const isRenderPost = (site) => RENDER_URL.test(site.urlText) && site.init !== undefined && site.method !== "GET";

function renderPosts(sources) {
  return Object.entries(sources).flatMap(([name, text]) => requestSites(parse(name, text)).filter(isRenderPost));
}

// A web search: the per-slot POST /api/references/matches, and the request a
// photo autofill sends through its `post` callback (whose body the autofill
// fills in, useWebSearch included).
function paidSearchSites(sources) {
  return Object.entries(sources).flatMap(([name, text]) => {
    const source = parse(name, text);
    const sites = requestSites(source);
    const matches = sites.filter((site) => site.urlText.includes("/api/references/matches"));
    const autofillPosts = callsTo(source, "runPhotoAutofill").flatMap((autofill) => {
      const post = property(autofill.arguments[0], "post")?.initializer;
      if (!post) return [];
      return sites.filter((site) => site.call.pos >= post.pos && site.call.end <= post.end);
    });
    return [...matches, ...autofillPosts];
  });
}

// ---------------------------------------------------------------------------
// Checkers. Each returns a list of problems; empty means the rule holds.
// ---------------------------------------------------------------------------

/** No paid request carries an abort signal, directly or through an opaque init. */
function signalProblems(sources) {
  const problems = [];
  const sites = [...renderPosts(sources), ...paidSearchSites(sources)];
  for (const site of sites) {
    const at = where(site.source, site.call);
    if (!site.init || !ts.isObjectLiteralExpression(site.init)) {
      problems.push(`${at}: a paid request's init is not an object literal, so what it carries cannot be checked`);
      continue;
    }
    for (const entry of site.init.properties) {
      if (ts.isSpreadAssignment(entry)) problems.push(`${at}: a paid request's init spreads ${entry.expression.getText()}`);
      else if (propertyName(entry) === "signal") problems.push(`${at}: a paid request carries an abort signal`);
    }
  }
  for (const [name, text] of Object.entries(sources)) {
    const source = parse(name, text);
    // The wrappers must not add a signal of their own.
    for (const helper of nodesOf(source, (node) => ts.isFunctionDeclaration(node) && REQUEST_FUNCTIONS.has(node.name?.text))) {
      if (nodesOf(helper, (node) => ts.isIdentifier(node) && node.text === "signal").length) {
        problems.push(`${where(source, helper)}: ${helper.name.text}() mentions a signal`);
      }
    }
    // The batch's AbortController goes to runBoundedBatch only: its worker
    // takes the board and nothing else, so the signal cannot reach a request.
    for (const batch of callsTo(source, "runBoundedBatch")) {
      const worker = batch.arguments[2];
      if (!worker || !isFunctionLike(worker)) problems.push(`${where(source, batch)}: the batch worker is not an inline function`);
      else if (worker.parameters.length > 1) problems.push(`${where(source, batch)}: the batch worker accepts the stop signal`);
    }
    for (const autofill of callsTo(source, "runPhotoAutofill")) {
      if (property(autofill.arguments[0], "signal")) problems.push(`${where(source, autofill)}: the autofill is given a signal`);
    }
  }
  return { sites: sites.length, problems };
}

/** Every render POST awaits flushBoardSaves for its own board first, and a failed save stops it. */
function flushProblems(sources) {
  const problems = [];
  const sites = renderPosts(sources);
  for (const site of sites) {
    const at = where(site.source, site.call);
    const fn = enclosingFunction(site.call);
    const flushes = callsTo(fn, "flushBoardSaves").filter(
      (flush) =>
        enclosingFunction(flush) === fn &&
        ts.isAwaitExpression(flush.parent) &&
        flush.end <= site.call.pos &&
        flush.arguments.length === 2 &&
        flush.arguments.every((argument) => site.urlText.includes(argument.getText())),
    );
    if (!flushes.length) {
      problems.push(`${at}: the render is not preceded, in the same function, by await flushBoardSaves(<its project>, <its board>)`);
      continue;
    }
    // A flush inside a try that ends before the render, whose catch neither
    // throws nor returns, would let a failed save fall through to the render.
    // (A try that holds the render too is fine: the throw skips the render.)
    for (const flush of flushes) {
      for (let node = flush.parent; node && node !== fn; node = node.parent) {
        const inTry = (inner) => inner.pos >= node.tryBlock.pos && inner.end <= node.tryBlock.end;
        if (ts.isTryStatement(node) && inTry(flush) && !inTry(site.call)) {
          const leaves =
            node.catchClause &&
            nodesOf(node.catchClause.block, (entry) => ts.isThrowStatement(entry) || ts.isReturnStatement(entry)).length > 0;
          if (!leaves) problems.push(`${at}: a failed flushBoardSaves is caught and the render still goes out`);
        }
      }
    }
  }
  return { sites: sites.length, problems };
}

const FORBIDDEN_RENDER_FIELDS = new Set(["input_fidelity", "background"]);

/** A render POST's body is a literal object with no input_fidelity and no background. */
function renderBodyProblems(sources) {
  const problems = [];
  const sites = renderPosts(sources);
  const checkObject = (object, at) => {
    for (const entry of object.properties) {
      if (ts.isSpreadAssignment(entry)) {
        const spread = unwrap(entry.expression);
        const branches = ts.isConditionalExpression(spread) ? [spread.whenTrue, spread.whenFalse].map(unwrap) : [spread];
        for (const branch of branches) {
          if (ts.isObjectLiteralExpression(branch)) checkObject(branch, at);
          else problems.push(`${at}: the render body spreads ${entry.expression.getText()}, whose fields cannot be checked`);
        }
      } else if (FORBIDDEN_RENDER_FIELDS.has(propertyName(entry))) {
        problems.push(`${at}: the render body sends ${propertyName(entry)}`);
      }
    }
  };
  for (const site of sites) {
    const at = where(site.source, site.call);
    const body = unwrap(property(site.init, "body")?.initializer);
    const stringified =
      body && ts.isCallExpression(body) && body.expression.getText() === "JSON.stringify" ? unwrap(body.arguments[0]) : undefined;
    if (!stringified || !ts.isObjectLiteralExpression(stringified)) {
      problems.push(`${at}: the render body is not JSON.stringify of an object literal`);
      continue;
    }
    checkObject(stringified, at);
  }
  // input_fidelity anywhere in code (comments are not nodes, so they do not count).
  for (const [name, text] of Object.entries(sources)) {
    const source = parse(name, text);
    for (const node of nodesOf(
      source,
      (entry) =>
        (ts.isIdentifier(entry) && entry.text === "input_fidelity") ||
        ((ts.isStringLiteral(entry) || ts.isNoSubstitutionTemplateLiteral(entry)) && entry.text.includes("input_fidelity")),
    )) {
      problems.push(`${where(source, node)}: input_fidelity in a component`);
    }
  }
  return { sites: sites.length, problems };
}

/** The import's autofill is free; the one paid autofill is the cost-stating confirm's. */
function importAutofillProblems(sources) {
  const problems = [];
  const reviewSource = parse("ReviewBoards.tsx", sources["ReviewBoards.tsx"]);
  const runs = callsTo(reviewSource, "runAutofill");
  const paidArgument = (call) => {
    const kind = call.arguments[2]?.kind;
    if (kind === ts.SyntaxKind.TrueKeyword) return true;
    if (kind === ts.SyntaxKind.FalseKeyword) return false;
    return null;
  };
  for (const call of runs) {
    if (paidArgument(call) === null) problems.push(`${where(reviewSource, call)}: runAutofill's paid flag is not a literal`);
  }

  // The handler the import dialog calls back (it reads options.autofillPhotos).
  const handlers = new Set(
    nodesOf(reviewSource, (node) => ts.isPropertyAccessExpression(node) && node.name.text === "autofillPhotos").map(
      (node) => enclosingFunction(node),
    ),
  );
  if (!handlers.size) problems.push("ReviewBoards.tsx: no handler reads options.autofillPhotos");
  for (const handler of handlers) {
    const inHandler = runs.filter((call) => call.pos >= handler.pos && call.end <= handler.end);
    if (!inHandler.length) problems.push(`${where(reviewSource, handler)}: the import handler starts no autofill`);
    for (const call of inHandler) {
      if (paidArgument(call) !== false) problems.push(`${where(reviewSource, call)}: the import handler's autofill can send a web search`);
    }
  }

  // Exactly one paid autofill, inside the paid-search confirm panel.
  const paid = runs.filter((call) => paidArgument(call) === true);
  if (paid.length !== 1) problems.push(`ReviewBoards.tsx: ${paid.length} paid autofill calls, expected exactly 1`);
  for (const call of paid) {
    let panel = call.parent;
    while (
      panel &&
      !(ts.isJsxElement(panel) &&
        panel.openingElement.attributes.properties.some(
          (attribute) =>
            ts.isJsxAttribute(attribute) &&
            attribute.name.getText() === "aria-labelledby" &&
            literalText(attribute.initializer) === "paid-search-title",
        ))
    ) {
      panel = panel.parent;
    }
    if (!panel) problems.push(`${where(reviewSource, call)}: the paid autofill is not inside the paid-search confirm`);
  }

  // Wherever useWebSearch is set in a component: false, or the paid flag.
  for (const [name, text] of Object.entries(sources)) {
    const source = parse(name, text);
    for (const entry of nodesOf(source, (node) => ts.isPropertyAssignment(node) && propertyName(node) === "useWebSearch")) {
      const value = entry.initializer;
      const allowed = value.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(value) && value.text === "paid");
      if (!allowed) problems.push(`${where(source, entry)}: useWebSearch is set to ${value.getText()}`);
    }
    if (nodesOf(source, (node) => ts.isShorthandPropertyAssignment(node) && node.name.text === "useWebSearch").length) {
      problems.push(`${name}: useWebSearch is passed as a shorthand property`);
    }
  }

  // The dialog itself starts nothing paid: it only reports the toggle.
  const dialog = parse("SmartsheetImportDialog.tsx", sources["SmartsheetImportDialog.tsx"]);
  if (callsTo(dialog, "runPhotoAutofill").length) problems.push("SmartsheetImportDialog.tsx: runs an autofill itself");
  if (nodesOf(dialog, (node) => ts.isIdentifier(node) && node.text === "useWebSearch").length) {
    problems.push("SmartsheetImportDialog.tsx: mentions useWebSearch");
  }
  return { problems };
}

// What BoardWorkflow imports and renders: [binding, module].
const STAGE_PIECES = [
  ["SampleBoard", "./SampleBoard"],
  ["CompareStage", "../CompareStage"],
  ["RenderClockRule", "../RenderClock"],
  ["RenderClockTime", "../RenderClock"],
  ["RenderClockNote", "../RenderClock"],
  ["CostFigure", "../CostEstimate"],
  ["ReceiptStamp", "../ReceiptStamp"],
];

function stagePieceProblems(text) {
  const problems = [];
  const source = parse("BoardWorkflow.tsx", text);
  const imported = new Map();
  for (const declaration of source.statements.filter(ts.isImportDeclaration)) {
    const bindings = declaration.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) imported.set(element.name.text, literalText(declaration.moduleSpecifier));
  }
  const rendered = new Set(
    nodesOf(source, (node) => ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)).map((node) => node.tagName.getText()),
  );
  for (const [binding, from] of STAGE_PIECES) {
    if (imported.get(binding) !== from) problems.push(`BoardWorkflow.tsx does not import ${binding} from "${from}"`);
    if (!rendered.has(binding)) problems.push(`BoardWorkflow.tsx does not render <${binding}>`);
  }
  if (imported.get("useRenderClock") !== "../RenderClock" || !callsTo(source, "useRenderClock").length) {
    problems.push("BoardWorkflow.tsx does not use useRenderClock");
  }
  return { problems };
}

// CLAUDE.md: 8.4px labels and buttons, 10px sub text, 11px body and controls,
// 14px headings and item titles; nothing larger.
const TYPE_SCALE = new Set(["8.4px", "10px", "11px", "14px"]);

function fontSizeProblems(css) {
  const problems = [];
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let declarations = 0;
  for (const match of code.matchAll(/(?<![-\w])(font-size|font)\s*:\s*([^;}]+)/g)) {
    declarations += 1;
    const [, name, raw] = match;
    const value = raw.replace(/!important/i, "").trim();
    if (name === "font") problems.push(`font shorthand "${value}" sets a size the scale check cannot read`);
    else if (!TYPE_SCALE.has(value)) problems.push(`font-size: ${value} is off the 8.4 / 10 / 11 / 14px scale`);
  }
  return { declarations, problems };
}

// Applies a mutation to one file and insists it changed something, so a stale
// mutation fails loudly rather than testing the unmutated source.
function mutate(sources, name, from, to) {
  const before = sources[name];
  const after = before.replace(from, to);
  assert.notEqual(after, before, `the mutation of ${name} no longer applies; update it to the current source`);
  return { ...sources, [name]: after };
}

// ---------------------------------------------------------------------------
// The guards
// ---------------------------------------------------------------------------

test("the guards read every review-boards component", () => {
  for (const name of ["BoardDrawer.tsx", "BoardWorkflow.tsx", "ReviewBoards.tsx", "SlotPhotos.tsx", "SmartsheetImportDialog.tsx"]) {
    assert.ok(COMPONENTS.includes(name), `${name} is missing from app/components/review-boards/`);
  }
});

test("no render or paid web search is sent with an abort signal", () => {
  const { sites, problems } = signalProblems(SOURCES);
  // The drawer render, the batch render, the per-slot search and the two
  // autofill posts (overview and drawer).
  assert.equal(sites, 5, "expected 5 paid request sites");
  assert.deepEqual(problems, []);

  const signalled = mutate(SOURCES, "ReviewBoards.tsx", /(\/renders`,\s*\{)/, "$1 signal: controller.signal,");
  assert.match(signalProblems(signalled).problems.join("\n"), /carries an abort signal/);
  const searchSignalled = mutate(SOURCES, "SlotPhotos.tsx", /("\/api\/references\/matches",\s*\{)/, "$1 signal: aborter.signal,");
  assert.match(signalProblems(searchSignalled).problems.join("\n"), /carries an abort signal/);
  const forwarded = mutate(SOURCES, "ReviewBoards.tsx", /async \(boardId\) => \{/, "async (boardId, _index, stop) => {");
  assert.match(signalProblems(forwarded).problems.join("\n"), /accepts the stop signal/);
  const opaque = mutate(SOURCES, "BoardWorkflow.tsx", /(\/renders`,\s*\{)/, "$1 ...renderInit,");
  assert.match(signalProblems(opaque).problems.join("\n"), /init spreads/);
});

test("every render POST awaits flushBoardSaves for its own board first, and a failed save stops it", () => {
  const { sites, problems } = flushProblems(SOURCES);
  assert.equal(sites, 2, "expected the drawer's render and the batch's render");
  assert.deepEqual(problems, []);

  for (const name of ["BoardWorkflow.tsx", "ReviewBoards.tsx"]) {
    const skipped = mutate(SOURCES, name, /await flushBoardSaves\(/, "await Promise.resolve(");
    assert.match(flushProblems(skipped).problems.join("\n"), /not preceded/, name);
  }
  const wrongBoard = mutate(SOURCES, "ReviewBoards.tsx", /flushBoardSaves\(projectId, boardId\)/, "flushBoardSaves(projectId, otherBoardId)");
  assert.match(flushProblems(wrongBoard).problems.join("\n"), /not preceded/);
  const swallowed = mutate(SOURCES, "BoardWorkflow.tsx", /throw new Error\(`Not rendered: your latest changes/, "void (`Not rendered: your latest changes");
  assert.match(flushProblems(swallowed).problems.join("\n"), /caught and the render still goes out/);
});

test("a render POST sends neither input_fidelity nor background", () => {
  const { sites, problems } = renderBodyProblems(SOURCES);
  assert.equal(sites, 2);
  assert.deepEqual(problems, []);

  const withBackground = mutate(SOURCES, "ReviewBoards.tsx", /JSON\.stringify\(\{ kind: "draft"/, 'JSON.stringify({ background: "transparent", kind: "draft"');
  assert.match(renderBodyProblems(withBackground).problems.join("\n"), /sends background/);
  const withFidelity = mutate(SOURCES, "BoardWorkflow.tsx", /kind: params\.kind,/, 'kind: params.kind, ...(params.variant ? { input_fidelity: "high" } : {}),');
  assert.match(renderBodyProblems(withFidelity).problems.join("\n"), /sends input_fidelity/);
  const spreadOptions = mutate(SOURCES, "BoardWorkflow.tsx", /kind: params\.kind,/, "kind: params.kind, ...renderOptions,");
  assert.match(renderBodyProblems(spreadOptions).problems.join("\n"), /cannot be checked/);
});

test("the import's photo autofill never sends a web search; the one paid autofill is the cost-stating confirm's", () => {
  assert.deepEqual(importAutofillProblems(SOURCES).problems, []);

  const paidImport = mutate(
    SOURCES,
    "ReviewBoards.tsx",
    /(autofillPhotos\)[\s\S]*?runAutofill\(project, \[\], )false/,
    "$1true",
  );
  const paidImportProblems = importAutofillProblems(paidImport).problems.join("\n");
  assert.match(paidImportProblems, /import handler's autofill can send a web search/);
  assert.match(paidImportProblems, /2 paid autofill calls/);
  const alwaysPaid = mutate(SOURCES, "BoardWorkflow.tsx", /useWebSearch: false,/, "useWebSearch: true,");
  assert.match(importAutofillProblems(alwaysPaid).problems.join("\n"), /useWebSearch is set to true/);
});

test("BoardWorkflow still imports and renders its stage pieces", () => {
  assert.deepEqual(stagePieceProblems(SOURCES["BoardWorkflow.tsx"]).problems, []);

  const noSample = SOURCES["BoardWorkflow.tsx"].replace(/<SampleBoard\b/, "<SampleBoardGone");
  assert.notEqual(noSample, SOURCES["BoardWorkflow.tsx"]);
  assert.match(stagePieceProblems(noSample).problems.join("\n"), /does not render <SampleBoard>/);
  const noStamp = SOURCES["BoardWorkflow.tsx"].replace(/import \{ ReceiptStamp \} from "\.\.\/ReceiptStamp";/, "");
  assert.notEqual(noStamp, SOURCES["BoardWorkflow.tsx"]);
  assert.match(stagePieceProblems(noStamp).problems.join("\n"), /does not import ReceiptStamp/);
});

test("every font size in review-boards.module.css is on the 8.4 / 10 / 11 / 14px scale", () => {
  const css = read("review-boards.module.css");
  const { declarations, problems } = fontSizeProblems(css);
  assert.ok(declarations > 0, "found no font-size declarations to check");
  assert.deepEqual(problems, []);

  assert.match(fontSizeProblems(`${css}\n.x { font-size: 12px; }`).problems.join("\n"), /12px is off/);
  assert.match(fontSizeProblems(`${css}\n.x { font-size: 0.8rem; }`).problems.join("\n"), /0\.8rem is off/);
  assert.match(fontSizeProblems(`${css}\n.x { font: 600 11px/1.2 sans-serif; }`).problems.join("\n"), /font shorthand/);
  // A commented-out size, a custom property and font-weight are not sizes.
  assert.deepEqual(fontSizeProblems(".x { /* font-size: 13px; */ --font-size-big: 20px; font-weight: 600; }").problems, []);
});
