# Material Collager

Browser app for generating interior-design material collage boards from real image
references, deployed as a Cloudflare Worker. References are sent to the OpenAI Image
API as actual image inputs — never downsampled to text descriptions.

Frontend visual-fidelity rules live in `AGENTS.md`. Read it before touching the
landing page or the generator UI.

**Design details come from the existing site.** Measure the running app — type,
colour and spacing — and match it. Do not design from `globals.css`: the
`.generator-shell` block near the end of that file overrides the earlier rules,
so the source reads nothing like what renders. The live scale is 8.4px uppercase
labels and buttons, 10px sub text, 11px body and controls, 14px headings and
item titles; nothing on any page is larger than 14px, and chrome text is black
or `#657069`, never the teal — which is reserved for state.

## Commands

```bash
npm run dev          # vinext dev on Miniflare — simulates D1/R2 locally, no CF account needed
npm run build
npm run lint
npm run typecheck
```

Node 22.13+ required (`engines` in `package.json`).

### Tests

`npm run test:transitions` is misnamed: its glob is `tests/*.test.mjs`, so it runs
the **entire** suite (1,371 tests), not just transitions. Use it as the run-all.

Individual suites:

```bash
npm run test:collage
npm run test:workbench            # uses --test-isolation=none: these suites share setup state
npm run test:workbench-export-import
npm run test:autoboard
npm run test:storage
npm run test:transitions
npm run test:scene-lab
npm run test:access
npm run test:release-readiness
```

Node's built-in runner over `tests/*.test.mjs`. `tests/test_*.py` covers the legacy
Python CLI and is deliberately not wired into npm.
Run them with `PYTHONPATH=src python -m unittest discover -s tests -p "test_*.py"`;
without `PYTHONPATH`, an installed `material_collager` elsewhere on the machine
can shadow `src/` and the run tests the wrong code.

Storage tests run real app modules against `tests/helpers/fake-worker-env.mjs`:
a `node:sqlite` D1 double that is strict where D1 is strict (binding
`undefined` throws; `batch()` is a transaction) and a Map-backed R2. Import
the helper first and load app modules with a dynamic `await import(...)` —
static imports resolve before its `cloudflare:workers` hook exists.

### Autoboard

Board-generation pipeline in `scripts/autoboard/`, run as `npm run autoboard -- <cmd>`.
Subcommands: `plan`, `generate`, `redraft`, `confirm`, `finalize`, `review`.

The slot rules and board assembly live in `app/lib/autoboard/`, not in
`scripts/autoboard/lib/`; the `.mjs` files there re-export them, so existing
imports are unchanged. Anything under `app/lib/autoboard/` must avoid `node:`
builtins, the `@/` alias and extensionless imports — `docs/autoboard-shared-core.md`
has the rules and the reasons, and `tests/autoboard-parity.test.mjs` enforces
them (nothing else does).

`buildBoards` also emits one `lighting_collage` board per unit type, gathering
every light fixture across the unit's rooms (id `<unit>-all-rooms-lighting`;
slot ids are `light_<rowId>` so review notes survive a sheet refresh). Membership
is `isLightFixture`, deliberately broader than the room boards' `light_fixture`
slot. When any of a unit's fixtures carries the sheet's Good/Better/Best tier
tag — `extractTier` reads it as either a leading `-Better- option -` or a
trailing `- BETTER` on the item name, both seen in the wild — this becomes
THREE boards per unit instead of one — `…-good-lighting`, `…-better-…`,
`…-best-…` — each holding its tier's items plus every untiered one
(`lightingTiersFor` in `match.ts`); a unit with no tiered fixture still gets a
single board. `docs/autoboard-shared-core.md` has the rules.

`review` starts a dependency-free `node:http` review UI on **port 4790** (`--port` to
override). Its render-workflow POST endpoints require `Content-Type: application/json`
as a CSRF defense.

The web equivalent is `/review-boards`: import a project's Smartsheet (picked
from the sheets the token can read) or a pasted or uploaded CSV, map any column
the reader did not recognise, pick the unit types and rooms you want, and it
builds and stores the boards. It runs the same core. A CSV is bounded before it
is parsed (5 MB, 10,000 rows, 400 columns, 4,000 characters a cell) and, like a
seeded or blank project, has no sheet to refresh from. The overview has three
views — Boards, All slots, Unplaced & hidden — and a board opens in a drawer
with a Draft → Confirm → Final rail. Storage is the lazily-created D1 tables
`autoboard_projects` and `autoboard_photos` plus R2 under `autoboard/`; reading a
sheet needs `SMARTSHEET_ACCESS_TOKEN`, which is a Secrets Store binding, not a
Worker secret — see Deploy. The preview is derived on every read from the stored
rows plus the edits, so a slot-rule change reaches every existing project;
`preview_json` is still written, without slot `candidates` or the `custom` flag,
under the 800 KB cap on rows plus preview.

Reference photos fill in three tiers. (1) The project's own Smartsheet: cell
images (via `/2.0/imageurls`), image-column URLs and row attachments, synced
`SMARTSHEET_SYNC_ROWS_PER_CALL` (10) rows per call — about half a Worker's
1,000-subrequest budget at worst — with the route answering `remainingRowIds`,
which the page sends back until it is empty or stops shrinking. The token goes
only to Smartsheet's API; the URLs it returns are fetched through the SSRF
guard with no credentials. (2) Each row's reference link: the image, or the
product page's `og:image` / `twitter:image` / `image_src`, then its JSON-LD
`image` (bounded). (3) A PAID OpenAI web search for the item name and SKU, run
only for `useWebSearch: true`: the overview's `Search the web (paid, up to N)…`
states the most it can cost and sends nothing until a second press. Import's
autofill toggle, `Autofill photos (N)` and a board's `Fetch missing photos` are
tiers 1–2 only. A slot's `Search web (paid)` sends one paid search per press,
with no confirm. A photo can also be a pasted URL or an upload. Nothing reaches
a board until it is selected: a person selects, an upload through a slot is
selected at once, and autofill selects only for a row with no selected photo,
never replacing a choice or picking a rejected photo. Stop, for autofill or a
batch render, starts nothing new and lets requests already sent finish; none
carries an abort signal.

A person's edits sit on top of the sheet's rows and survive a refresh, in
`autoboard_row_edits` by kind: pins (`SlotPin`, honoured by `assignSlots` when
passed), row removals, hand-added rows for projects with no sheet (blank,
seeded, CSV), `override` (a row's fields, edited locally), `board_title`,
`custom_board` and `excluded_board`. None writes the sheet. Adding an item to a
sheet-backed project does: a new row INTO the sheet, filed under its unit type
and room, then re-read (`app/lib/autoboard/sheet-write.ts`). A whole BOARD can
be removed (`excludeBoards` in `app/lib/autoboard/row-edits.ts`) — its rows stay
and still count toward any other board they belong to, only that one board's
card disappears, in both the preview and the built boards alike — and restored
from the project's Removed boards list. A declared board (`+ New board`, or
`Duplicate` as a `<Room> — Alt N` scheme) needs an id new to the project: one
already on the preview, or removed, is refused (restore a removed one instead).
A scope the automatic rules do not map is isolated (`isolateScope`), its rows
reaching only its declared boards; lighting is declared only unit-wide ("All
Rooms", "All Rooms — Alt N"), never as a tier board. A duplicate's copies are
manual rows with shared R2 photo objects (deleted only when no record still
references them). A swap makes one row a slot's winner in one batch. A move
pins the row to the target slot and changes its unit or room only for a board
in another one (it then competes on that room's other boards too); a move onto
a unit-wide lighting board keeps the row's room. Room labels that already had
boards never change (`normalizeRoomLabel`), since board ids, and everything
keyed by them, are minted from them. Rules in `docs/autoboard-shared-core.md`.

A render is recorded before it is paid for: `pending`, then `candidate` when the
image lands, or kept as `failed` when the image API may have been reached and no
image came back (only `neverReachedImageApi` deletes the row). Both live in the
existing `status` column — no schema change — and neither offers an image, a
pick or a layout source. A `pending` row older than `PENDING_RENDER_STALE_MS`
(15 minutes, three times one image-edit attempt's ceiling, since a render makes
one attempt) is reported as `failed` when it is read, so a render whose Worker
died can be deleted; the D1 row stays `pending`, so a late image still lands as
a `candidate`. The DELETE route answers 409 for a younger `pending` row and
deletes nothing. A requested quality is saved to the board first
(`renderProjectBoard`), so the render is current when it lands. Every render —
a drawer's, or each board of an overview batch — and every hand-off first awaits
`flushBoardSaves` (`app/lib/board-save-registry.ts`); a board whose edits could
not be saved is not sent. `Render selected (N)…` opens a statement of the paid
renders and their estimate first, then runs up to 3 at a time. `Open in
Generator` asks before it replaces the Generator's saved draft.
`tests/autoboard-review-boards-guards.test.mjs` guards the client side of these
rules.

Server-side URL fetching is an SSRF surface — a sheet cell is untrusted input.
`app/lib/autoboard/photo-sources.ts` holds the guard; read it before touching
anything that fetches. See `docs/autoboard-shared-core.md`.

Every server-side fetch of a user-supplied URL goes through
`app/lib/guarded-fetch.ts` (`fetchPublic` validates each redirect hop with
`assertFetchableUrl` before requesting it; `readCapped` streams against a byte
cap). CLI render ids are never reissued (`lastIssued` in each board's render
record), a queued confirm/final runs from the source it was queued against,
and an in-place photo replacement records a per-path digest
(`board.imageDigests`) that `selectionHash` folds in.

`npm run autoboard:seed-web -- --project 651-belmont [--select]` fills a running
`/review-boards` from a tracked project definition and the library root the
scaffold already built — the web board's D1/R2 state is per-machine, so a fresh
checkout otherwise means collecting a photo for every row by hand before the
first draft. It reads the library and uploads copies through the app's own API;
nothing in the library root is touched. A project seeded this way has no sheet
behind it, so `refresh` refuses it by design.

Projects without a Smartsheet sheet of their own live as tracked definitions in
`scripts/autoboard/projects/`; `npm run autoboard:scaffold -- --project <id>` turns one
into the library root (`build_manifest_v2.csv` + `_BUILD_LOG.csv` + photo folders) that
`plan --offline --library-root` reads, and `--fetch-images` pulls each item's vendor
reference photos from the project's `<id>-images.json` (URLs only — the image files are
third-party product photography and are never committed). 651 Belmont is the first — see
`docs/autoboard-651-belmont.md`, which also covers running its review board on port 4791
alongside Wieland's on 4790.

### CLI bridge

`npm run cli-bridge` starts a loopback-only helper on **port 4795** that the
workbench's Claude CLI and Codex CLI nodes call directly from the browser, so
they run on the user's Claude / ChatGPT subscriptions, not API keys. It strips
every API-key env var from the CLIs (one left set, in the environment or in
`~/.claude/settings.json`'s `env` block, would be billed instead of the
login) and runs them with no tools. Pure logic
is in `scripts/cli-bridge/lib.mjs`, tested by `tests/cli-bridge.test.mjs`;
`docs/cli-bridge.md` has the rules and the reasons.

The **Prompt Expert** node (`promptExpert`) always runs codex on `gpt-6-astra`
with `persona: "gpt-image-2.6-prompting"`; its output is prompt text only, for
an Image Generation / Image Edit / Test node's Prompt port. The bridge prepends
`scripts/cli-bridge/personas/gpt-image-2-6-prompting.md` (a fixed server-side
path, read once at startup — restart the bridge after editing it; codex only;
capped at 40k chars, separate from the 32k instruction cap). A persona run's
response echoes `persona` and the node refuses an answer without it, so a
bridge older than the persona can't silently run without the guide. Keep that
file and `docs/reference/openai-image-prompting.md` in step; both paraphrase
OpenAI's guide rather than quoting it.

## Architecture

| Path | Role |
|---|---|
| `app/` | The live Next.js App Router source — pages, `app/api/*` handlers, `app/lib/*`, `app/components/*` |
| `app/lib/autoboard/` | Board-building rules shared by the CLI and the web review board — see `docs/autoboard-shared-core.md` before adding to it |
| `worker/` | Cloudflare Worker entry (`index.ts`, per `wrangler.jsonc` `main`); gates on Access JWT, then delegates to vinext's app-router entry |
| `src/material_collager/` | Legacy Python CLI, superseded by the web app but still shipped |
| `db/` | Drizzle schema over D1; tables are created lazily |
| `scripts/` | Autoboard pipeline plus release-validation and QA scaffolding scripts |
| `references/` | Approved design reference assets — the fidelity source of truth per `AGENTS.md` |

Image generation entry point is `app/api/generate/route.ts` (edge runtime).

Upstream prompting and parameter rules for the model this app runs on are
distilled in `docs/reference/openai-image-prompting.md` (OpenAI's GPT Image 2.5
guide). Read it before changing prompt construction in `app/lib/collage.ts`,
`src/material_collager/prompts.py`, or the autoboard stage payloads — it covers
reference-role assignment, multi-turn edit constraints, size limits, and the
transparency rules.

## Cloudflare bindings

Declared in `wrangler.jsonc`: `DB` (D1, `material-collager-db`), `OUTPUTS` (R2),
`IMAGES` (image optimizer behind `/_vinext/image`). The `AI` (Workers AI)
binding is gone along with `/api/workbench/inpaint`: the only image model the
site calls is OpenAI's `gpt-image-2.6-sunburst` (plus the 2.5 snapshot, from the
Workbench's Test node only). Access vars `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`
are enforced by `worker/access.ts`.

## Deploy

Push to `main` triggers `.github/workflows/deploy.yml`, which resolves the real D1
UUID via `wrangler d1 list` before `wrangler deploy` — the UUID in `wrangler.jsonc`
is a local placeholder, so do not treat it as real. A `verify` job (lint, the full
node:test suite, the typecheck gate) runs on every pull request and before every
deploy; `deploy` needs it. Repo secrets required:
`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`. `OPENAI_API_KEY` is a runtime Worker
secret set separately (`wrangler secret put`), and locally lives in git-ignored
`.dev.vars`. `SMARTSHEET_ACCESS_TOKEN` is NOT a Worker secret: it lives in the
account-level Secrets Store and reaches the Worker through the
`secrets_store_secrets` binding in `wrangler.jsonc`, arriving as an object with
an async `get()`. `.dev.vars` cannot supply it (the binding owns the name);
locally, create a copy in Miniflare's emulated store once per machine with
`npx wrangler secrets-store secret create <store-id> --name SMARTSHEET_ACCESS_TOKEN --scopes workers`.
The workflow's **List Worker secrets** step prints `wrangler secret list` (names
only) every run. See `docs/DEPLOYING.md`.

**Local dev enforces the Access gate.** `CF_ACCESS_TEAM_DOMAIN` and
`CF_ACCESS_AUD` are set in `wrangler.jsonc` `vars`, and Miniflare reads that
block too, so `npm run dev` answers 403 to every page with nothing in front of
localhost to mint a JWT. Blank both in `.dev.vars`, which overrides
`wrangler.jsonc` — `.dev.vars.example` has the full local set.

## Gotchas

- Dev, build, and start all run through `vinext`, not `next` directly. Reaching for
  `npx next dev` will not work.
- Tests need `node --experimental-strip-types`. That strips types only — no enums,
  namespaces, decorators, or constructor parameter properties in anything a test
  imports. `tsconfig.json` sets `erasableSyntaxOnly` so `npm run typecheck`
  rejects them; without it both `tsc` and `eslint` accept all four and only
  `node --test` fails. It also sets `verbatimModuleSyntax`, because a
  value-position import of a type is a link-time `SyntaxError` that neither gate
  can see.
- `npm run typecheck` is not a pass/fail gate: 7 errors pre-date this tree
  (workbench, scene-lab, `db/index.ts`, and the `examples/` tree). The gate is
  `node scripts/typecheck-baseline.mjs`: it fails when tsc reports more errors
  than `scripts/typecheck-baseline.json` records, or when tsc does not run
  cleanly. Pay debt down by lowering that number, never by raising it. A run
  that stopped before type-checking fails too: an option error (a `types`
  entry that does not resolve because `node_modules` is stale), a syntax error
  or a missing global type makes tsc report a few errors, under the baseline,
  having checked nothing. The gate runs `tsc --listFilesOnly` first to catch
  the first two, since that pass reports option and syntax errors but no type
  errors. Cloudflare's own types come from `@cloudflare/workers-types` via
  tsconfig `types`; that array also has to list `node`, because naming it at all turns
  off automatic `@types/*` inclusion. `db/index.ts` still errors because
  workers-types' generic `Env` has no bindings — the fix is a generated
  `worker-configuration.d.ts` from `wrangler types`, not a hand-written
  declaration.
- Request bodies cap at 32 MB (`next.config.ts` `serverActions.bodySizeLimit`), applied
  to route handlers too. References always go up as multipart files, and the
  browser budgets the body under that cap (`app/lib/image-transport.ts`). The
  chunked `/api/references/start|part|complete` upload and the `file_id` edit
  form were deleted with Economy, their only client; `/api/references/analyze`,
  `matches` and `import` remain.
- Never send `input_fidelity`. The `/v1/images/edits` schema lists the field
  with no model restriction, but `gpt-image-2.5-sunburst-2026-09-08` answered
  HTTP 400 `invalid_input_fidelity_model` (verified live 2026-09-08), and
  `gpt-image-2` rejected it too. The current `gpt-image-2.6-sunburst` does not
  document it at all, so it stays unsent; do not re-add it on the strength of
  the schema.
- `gpt-image-2.6-sunburst` is the only model the Workbench and Generator call,
  and it has no dated snapshot, so the alias is also the wire id.
  `resolveWireModel` (`app/lib/sunburst.ts`) returns Sunburst for any input
  except `TEST_MODEL_2_5` (`gpt-image-2.5-sunburst-2026-09-08`), which only the
  Workbench's **Test** node sends, to compare 2.5 against 2.6. The node kind picks
  that model (`executeGeneration`'s `model` option), never a param, and the bare
  2.5 alias that stale tabs carry still renders on 2.6. Saved graphs and
  imports run `normalizeImageModelParams` so a stored 2.5 id re-signs the node
  instead of serving its old 2.5 render as current.
- GPT Image 2.6 extras in the Workbench (`modelSupports` in `sunburst.ts` gates
  them; the Test node's 2.5 snapshot refuses all three, and `/generator` sends
  none of them):
  - `complexity` (low/medium/high) is sent only when a node sets it; unset
    means the API default, high. The Test node's import rules drop it.
  - SVG/GIF output is Image Generation only (text-to-image). GIF sizes use
    `validateGifSize`, which has no pixel floor; frames × pixels × n must fit a
    budget the API enforces and reports. Model-made SVG is sanitized before it
    is cached. `fileFromCacheKey` refuses SVG/GIF unless the caller passes
    `allowVectorAndAnimated`; only Export/Download and Save to Library pass it,
    and Save to Library then refuses them itself.
  - `markup` is Image Edit only and never combined with a mask. Its size-match
    and transparency checks run in the browser only; the edge route can't
    decode images.
  - The output-token table keys `svg`, `gif=<frames>` and complexity low/medium
    separately; unset and "high" share the original three-part key.
  - Ports marked `explicitOnly` (Image Edit's Markup) are never auto-attached
    on a drop onto the card.
- A render's cost is dominated by reference images, not by quality. Measured on
  a 6-reference board at quality `low`: 8,349 image input tokens ($0.067) vs 158
  image output tokens ($0.005) — 88% of the bill, and image input does not vary
  with the quality tier. Roughly 1,391 image input tokens per reference. The
  Images API also reports no `cached_tokens` at all, so prompt caching does not
  apply to `/v1/images/edits`.
- `package.json` scripts use Bash-style globs while `README.md` documents PowerShell
  continuations. Match the shell you are actually in — this repo mixes both.
- `wrangler.jsonc` sets `keep_vars: true` so variables added in the Cloudflare
  dashboard survive `wrangler deploy`. Without it a Text-type dashboard variable
  is deleted on every push to `main` (secrets are kept either way) — which is how
  a token that was "put in Cloudflare" can be gone after the next deploy.
- An incoming request's `signal` only fires on a client disconnect when
  workerd's `enable_request_signal` compatibility flag is on, and
  `wrangler.jsonc` does not set it — so a route's abandoned-request check
  (`autoboard-renders.ts`'s `signal`) fires for an injected signal (the
  tests) but not a real disconnect in production today. The flag stays off
  deliberately: it would change `request.signal` for every route, and
  aborting mid-call can leave an accepted, billed edit unrecorded.
- Any paid board action (a render) must `await flushBoardSaves(projectId,
  boardId)` first (`app/lib/board-save-registry.ts`; see `triggerRender` in
  `BoardWorkflow.tsx` and `runBatch` in `ReviewBoards.tsx`). It waits for the
  open drawer's save queue and for a closed drawer's last flush, so a render
  from the overview sees exactly what was typed, and a failed save stops the
  render.
- Economy (Batch API, half price) was removed: no gpt-image-2.6 model supports
  Batch, and Flare costs the same as Sunburst. Generator History reads
  `GET /api/jobs` and `GET /api/jobs/[id]/output`; legacy economy rows stay in
  `generation_jobs` until retention expires.
