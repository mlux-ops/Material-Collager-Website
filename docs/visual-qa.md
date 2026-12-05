# Visual QA - Sunburst migration Task 2 Autoboard Review

Date: 2026-09-08
Status: **PASSED - LOCAL ONLY**

## Environment

- Local URL: `http://127.0.0.1:4199/`
- Browser: Playwright CLI (`autoboard-review` session)
- Viewports: 1440 x 900, 1280 x 800, 1024 x 768, 390 x 844
- Scope: Local Review board controls and persisted render-option summary; the
  render button was not activated and no paid/live image request was made.

## Checks

| Check | Result |
| --- | --- |
| Quality control | Passed; Stage default, Low, Medium, High, Extra high, Max, and Auto are visible |
| Background control | Passed; Solid white is selected by default and Transparent is available |
| Cost treatment | Passed; controls say cost after completion and history entries say cost unavailable when usage is absent |
| Review layout at required desktop/mobile viewports | Passed; no horizontal overflow or clipped option controls observed |
| Browser console during load | Passed; 0 errors, 0 warnings |

## Evidence captured

- [1440 x 900](../output/playwright/autoboard-review-1440x900.png)
- [1280 x 800](../output/playwright/autoboard-review-1280x800.png)
- [1024 x 768](../output/playwright/autoboard-review-1024x768.png)
- [390 x 844](../output/playwright/autoboard-review-390x844.png)

## Discrepancies fixed

- Added saved quality/background controls and a summary that includes the Final
  high minimum while preserving old-plan defaults.
- Added per-render metadata and status-aware cost text so pending, completed,
  and failed states do not imply a pre-render estimate.
- Completed status now reads usage cost from the stage that just finished;
  an earlier draft cannot mask a Confirm or Final result.
- Added an empty favicon response so the local browser console remains clean.

## Remaining known deviations

This pass did not click a render control or contact the deployed Worker. Queue,
request-payload, persistence, stale-candidate, duplicate-prevention, and actual
usage-cost behavior are covered by mocked regression tests.

## No-deploy confirmation

No deploy, publish, production-state write, or paid/live image request occurred.

---

# Visual QA - Sunburst migration Task 1

Date: 2026-09-08
Status: **PASSED - LOCAL ONLY**

## Environment

- Local URL: `http://127.0.0.1:3000/generator`
- Browser: Playwright CLI (`sunburst` session)
- Viewports: 1440 x 900, 1280 x 800, 1024 x 768, 390 x 844
- Scope: Generator setup controls only; no generation was submitted and no paid
  image call was made.

## Checks

| Check | Result |
| --- | --- |
| Solid white background is the default | Passed; visible in all four viewports |
| Background control is visible and labeled | Passed; `Solid white` shown in all four viewports, then `Transparent` selected and verified in Browser |
| Quality control retains high default | Passed; `High` shown in all four viewports |
| Generator layout at required desktop/mobile viewports | Passed; no horizontal overflow or clipped background control observed |
| Browser console during load | No migration-related errors observed |

## Evidence captured

- [1440 x 900](../output/playwright/generator-task1-1440x900.png)
- [1280 x 800](../output/playwright/generator-task1-1280x800.png)
- [1024 x 768](../output/playwright/generator-task1-1024x768.png)
- [390 x 844](../output/playwright/generator-task1-390x844.png)
- [1440 x 900 with Transparent selected](../output/playwright/generator-task1-1440x900-transparent.png)

## Discrepancies fixed

- Removed the legacy fixed-dollar labels from the Final Render Now and Economy
  Final actions; both now state that usage-based cost is shown after completion.
- History download labels now reflect the persisted output format instead of
  always claiming PNG.
- The new Background control fits the existing setup rail at each required
  viewport and preserves the established default visual state.

## Remaining known deviations

This pass did not submit a live generation request, upload references, or
exercise paid rendering in the browser. Those behaviors are covered by mocked
regression tests in Task 1; production/deployment verification remains outside
this implementation pass.

## No-deploy confirmation

No deploy, publish, or production-state write occurred during this QA pass.

---

# Visual QA - Workbench dialog focus containment (WP-3B, R14)

Date: 2026-09-22
Status: **KNOWN GAPS RECORDED - BROWSER PASS DONE 2026-09-23**

## Scope

`useModalFocus` (`app/components/workbench/useModalFocus.ts`) now contains
Tab/Shift+Tab inside a Workbench dialog, moves focus in on open, supports
Escape, and restores focus on close. Applied to the template chooser
(`TemplateGallery`), `ExportDialog`, `GraphManager`'s dialog, and `Spotlight`'s
own dismissible-modal render (the compact "Add node" overlay). This pass was
implemented and verified via lint + the typecheck gate only; the controller
runs the browser checks (see below) once, after integration, since several
worktrees cannot share the one dev server.

## Known gaps (deliberately not wired to useModalFocus)

- **Wire-drop-to-empty-canvas prompt** (`WorkbenchApp.tsx`, the
  `role="dialog"` rendered inline inside `CanvasInner`'s `wirePrompt && (...)`
  block, `aria-label="Connect to a node"`). It renders inline in a
  conditionally-executed branch of an existing component's render, not its
  own function component, so a `useModalFocus` call there would be
  conditional -- hooks cannot be called conditionally. Extracting it into its
  own component is a larger change than this defect needs and was not
  verified as part of this review.
- **Restore-error alertdialog** (`WorkbenchApp.tsx`, `role="alertdialog"`,
  `aria-label="Could not load your workbench"`). Same inline-conditional
  constraint. This one is deliberately non-dismissable (no
  `useModalDismiss`/backdrop-click/Escape path already, by design -- see its
  own comment) and **must stay non-dismissable** in any later change that
  gives it a focus trap; only a Retry that actually succeeds may let the user
  out of it.
- **Three node-editor dialogs outside this pass's scope entirely** (not
  inline-conditional -- each is its own component -- so nothing here explains
  why they were skipped; they simply were), found by `grep -rn 'role="dialog"'
  app/components/workbench/nodes/`. Each uses `useModalDismiss` for its close
  animation but never `useModalFocus`: no Tab containment, no focus-in on
  open, no restore-focus-on-close, and each already has its own `window`-level
  `keydown` handler for Escape that a later `useModalFocus` wiring would need
  to reconcile, not just add to -- the three do not agree on what Escape does:
  - `crop-editor.tsx`, `aria-label="Crop the image"`. A draft polygon in
    progress absorbs Escape (clears it); otherwise Escape closes the dialog.
  - `maskedEdit.tsx`, `aria-label="Draw the mask to edit"`. Escape only ever
    clears a draft polygon (a no-op if there isn't one) and never closes the
    dialog -- its Cancel/Apply buttons are the only close path.
  - `viewImage.tsx`, `aria-label="Full-resolution image"`. No polygon
    concept; Escape always closes.

## Fix round 1 — Escape wiring corrected

Date: 2026-09-23

Review found two dialogs where Tab containment shipped without a working
Escape-to-close:

- `GraphManager`'s dialog omitted `onEscape` entirely, so outside of an
  in-progress rename, Escape no longer closed the Graph Manager (only the
  rename row's own handler ran, and that only cancels the rename). Fixed
  with a guarded `onEscape`: `if (renamingId === null) requestClose();` —
  `useModalFocus`'s document-level capture listener calls `preventDefault()`
  but never `stopPropagation()`, and the rename input's own Escape handler
  doesn't consult `defaultPrevented`, so both behaviors now coexist: Escape
  during a rename still only cancels the rename (the guard skips the dialog
  close), and Escape anywhere else in the dialog now closes it, matching
  every other Workbench dialog.
- `Spotlight`'s own dismissible-modal render omitted `onEscape`, reasoned at
  the time as redundant with the search input's own local Escape handler.
  That reasoning missed that Tab containment now keeps focus inside the
  dialog on non-input controls (result buttons) too, where the local handler
  never fires — Escape did nothing there. Fixed by wiring
  `onEscape: requestClose`; when the input does have focus, both handlers
  now fire for the same keypress, which is harmless because
  `useModalDismiss`'s `requestClose` ignores a repeat call while already
  closing (its `timeoutRef` guard).

## Live browser pass (2026-09-23)

Environment: `vinext dev` from the main checkout at the merged remediation
(PR #69), Chromium in the Claude browser pane, 1440x900 unless noted.

- **Template chooser:** passed.
  - Focus lands inside the dialog when it opens, and 10 Tabs stay inside.
  - Shift+Tab from the first control (Skip) wraps to the last.
  - Escape closes it, and focus is not left on a removed node.
- **Export dialog:** passed. Focus lands inside when it opens (with one Note on
  the canvas), 10 Tabs stay inside, and Escape closes it.
- **Graph Manager (the toolbar's "Workbenches" button):** passed.
  - Escape with no rename in progress closes it.
  - During a rename, Escape cancels only the rename, and the dialog stays open.
    A typed name is not saved.
  - 15 Tabs stay inside.
  - Found: when a rename ended from the keyboard, focus fell to `<body>`. Fixed
    in the follow-up PR. Focus now returns to that row's Rename button, and
    Enter no longer re-presses that button and reopens the rename. Clicking away
    still saves.
- **Task 3B.1 (R17):** passed. With `window.prompt` returning `null`, "+ New
  workbench" creates nothing: the row count and the active workbench are
  unchanged.
- **Task 3B.3 (R15):** passed. `/workbench` reaches the app normally. The
  failed-chunk branch stays a code read.
- **Compact "+ Add" overlay (390x844):** passed. Escape closes it from a
  node-type result button and from the search input. On desktop, the left-hand
  "Add node" palette is a permanent panel, not a dialog, so Escape does nothing
  there by design.

---

# Visual QA - Workbench Node Editor Phase 2 (S32)

Date: 2026-07-25
Status: **PENDING - NOT YET EXECUTED**

## Explicit status

No browser session has been opened for this QA pass. Every row in the
checklist and viewport matrix below is unverified and marked PENDING. This
implementation pass (plan-refined.json S1-S31, plus seven post-approval fix
rounds) completed the code, the framework-free unit-test gate (`npm run
test:workbench`, 127/127 passing), `npm run lint` (0 errors), `npx tsc
--noEmit` (0 workbench-scoped errors), and `npm run build` (production build
succeeds). It did **not** include a real
Browser tool session against a running `vinext dev`/`vinext start` instance,
so none of S32's required screenshots, interaction checks, or the seeded-v1-
IndexedDB migration check have been captured. Do not treat this section as
evidence that visual/browser QA occurred - it is a scaffold recording exactly
what remains to be checked, per plan.

## Required viewport matrix (all PENDING)

| Viewport | Purpose | Status |
| --- | --- | --- |
| 1440 x 900 | Primary desktop workbench canvas | PENDING |
| 1280 x 800 | Secondary desktop size | PENDING |
| 1024 x 768 | Smallest supported desktop size | PENDING |
| 390 x 844 | Touch/stylus Masked Edit region modal ONLY (workbench is desktop-first otherwise) | PENDING |

## Required states/screenshots (all PENDING)

| # | State | Plan step | Status |
| --- | --- | --- | --- |
| 1 | Empty-canvas templates gallery (3 domain presets + blank) | S25 | PENDING |
| 2 | A wired multi-node graph with source-kind edge colors, verified to survive a save + reload (colors re-derived from source-handle metadata, not persisted) | S1 | PENDING |
| 3 | A paused Reference Finder awaiting selection, candidate cards visible (thumbnail/source/confidence/official badge) | S11 | PENDING |
| 4 | A Variations candidate grid with an active-candidate selection (not index 0) propagating downstream | S14 | PENDING |
| 5 | The Masked Edit region-selection modal, exercised via touch/stylus at 390x844 | S15 | PENDING |
| 6 | A report/QA-correction chain: Accuracy Reviewer -> QA Correction with a corrected image | S17/S18 | PENDING |
| 7 | Pin badge, "Cached - no charge" badge, high-cost confirm dialog, and the Draft mode toggle, all visible in one or more screenshots | S21/S27/S28 | PENDING |
| 8 | Inspector panel (selected node), Spotlight add-menu (search + drag-wire-to-empty-canvas filtered by compatible kind), and the Graph Manager UI (new/rename/delete/switch) | S29 | PENDING |

## Required interaction checks (all PENDING)

- [ ] Connect/validate/reject: Photo(image) and References(references) both validate into a reference input; text->image is rejected.
- [ ] Run workflow, then Cancel mid-run; confirm the paid upstream call is actually aborted (network tab), not just the UI state.
- [ ] Reference Finder pause/resume: run halts at Finder with downstream nodes idle (not failed); picking a candidate resumes downstream execution and reuses cached ancestors (no re-bill visible in Network tab).
- [ ] Retry-from-failed-node after a mid-graph failure re-runs only from the failed node onward.
- [ ] A node missing a required input shows a disabled Run button with a visible reason.
- [ ] aria-live region announces run start/finish/failure (verify via accessibility tree/screen reader or the DOM `aria-live` node's text changes).
- [ ] Export a graph to JSON, then import it back; confirm images and structure round-trip.
- [ ] Attempt a cyclic connection (e.g. wiring QA Correction's output back to the Accuracy Reviewer it descends from) and confirm it is rejected.

## Required IndexedDB migration check (PENDING - cannot be done in a Node unit test, W4)

- [ ] Seed a populated v1 database (the pre-named-graph `current` singleton, with at least one Photo/References upload and one paid-node output) in a real browser profile.
- [ ] Load the workbench and confirm the `onupgradeneeded` v1->v2 transaction migrates it into a named graph with no data loss and no orphaned legacy `blob:` keys (inspect via DevTools > Application > IndexedDB).
- [ ] Confirm a node with multiple blobs (uploads + candidates + thumbnails + pinned/active outputs) round-trips without key collisions, and that multiple named graphs coexist without blob-key collisions.

## No-deploy confirmation

No `wrangler deploy` or any production push has been run as part of this
implementation pass. All changes remain uncommitted in the working tree per
the pipeline's stage-6 instructions.

## Next action

A future pass with an interactive Browser tool session against
`vinext dev`/`vinext start` (local URL, e.g. `http://localhost:3000/workbench`
or the project's configured dev port) must complete every PENDING row above,
replacing "PENDING" with the actual observed result (Passed/Failed/Notes) and
attaching real captured evidence, before S32 can be considered satisfied.

---

# Visual QA - Scene Lab V2 production promotion

Date: 2026-07-18

## Scope

Promote the approved Scene Lab V2 linear glass rail from GitHub commit `6f62bf58198eb6b005ab7db7dfd30d5b59f9f5db` to the production Library homepage. Preserve the original Scene Lab at `/scene-lab`, the V2 review route at `/scene-lab-v2`, the Generator, API routes, and Library data integration.

## Environment

- Local URL: `http://localhost:4173/`
- V2 review URL: `http://localhost:4173/scene-lab-v2`
- Browser: Codex in-app Browser
- Desktop viewport: `1280 x 720`

## Checks

| Check | Result |
| --- | --- |
| Production homepage renderer | `scene-wheel-v2-linear-glass` |
| Library source | `/api/library`, with completed-collage fixtures as local fallback |
| Native scroll progression | Passed; progress changed from `0.00000` to `0.76444` |
| Glass hover extraction | Passed; hovered pane separated and displayed its title |
| Pane viewer | Passed; click opened the full Warm oak fixture collage viewer |
| Horizontal overflow | None observed |
| Browser console | No errors or warnings observed |
| Automated checks | Scene Lab tests, lint, and production build passed |

## Evidence captured

- Settled desktop rail at initial progress.
- Scrolled rail with a visibly different pane composition.
- Hover title and glass-pane extraction.
- Full collage viewer after pane selection.

## Discrepancy fixed

The previous deployment promoted a separate world-space QA prototype. The tested V2 implementation is a distinct linear-glass rail under `app/components/scene-wheel-v2`; the homepage now loads that exact renderer.

## Remaining known deviations

- Mobile acceptance is intentionally out of scope at the user's direction.
- The original `/scene-lab` remains available as V1 and is not the production homepage.

## Navigation restoration

Date: 2026-07-18

- Restored the approved 580 px desktop navigation cluster: `MATERIAL COLLAGER / LIBRARY / GENERATOR`.
- Confirmed all three controls are visible above the Scene Lab V2 canvas at `1280 x 720`.
- Confirmed `GENERATOR` navigates from `/` to `/generator` and the working Board setup screen renders.
- Confirmed no framework overlay and no Browser console errors or warnings.
- Mobile navigation remains outside this acceptance scope at the user's direction.

## Wheel interaction repair

Date: 2026-07-18

- Reproduced the deployed regression: downward mouse-wheel input left both `window.scrollY` and scene progress unchanged.
- Changed Scene Lab V2 to consume wheel deltas directly and advance the glass rail in either direction, while preserving native-scroll updates for keyboard and scrollbar input.
- Browser acceptance requires forward wheel input to increase progress and reverse wheel input to return toward the starting composition without console errors.

## iPhone 15 Pro Max responsive pass

Date: 2026-07-18

- Target viewport: `430 x 932` CSS pixels, portrait orientation.
- Mobile navigation must fit the usable viewport with three 58 px touch targets and the approved `MATERIAL COLL.` abbreviation.
- Mobile WebGL framing uses the same rail geometry with a portrait-specific camera fit so the diagonal pane field fills the viewport instead of collapsing into a clipped sliver.
- The page opts into `viewport-fit=cover`; navigation, captions, and the viewer account for iPhone safe-area insets.
- The rail preserves vertical touch panning, and the full-screen viewer exposes a 44 px minimum Close target.
- The Generator fits the phone viewport without inner horizontal overflow, respects top/bottom safe areas, and exposes 44 px minimum form and button targets without changing application behavior.
- Desktop camera values remain unchanged.

## iPhone 15 final usability audit

Date: 2026-07-18

- The collage viewer locks background scrolling, moves focus to its Close control, restores focus on dismissal, and keeps the underlying rail inert while the dialog is open.
- Generator disclosure rows, Add item, remove-item, help, save/reset, and primary action controls expose at least 44 px touch targets in portrait and landscape layouts.
- Generator help text opens as a viewport-contained banner below the fixed navigation so field explanations never clip off either edge of the phone.
- Generator text inputs, selects, and textareas render at 16 px on phones to prevent Mobile Safari from zooming the page when a field receives focus.
- Portrait and landscape layouts account for iPhone safe areas; the landscape Library and Generator retain their wider desktop-derived composition without horizontal overflow.
- Local visual QA can freeze the WebGL rail deterministically with `?qa=1&progress=0.00` through `1.00`; production browsing keeps the normal continuous scroll behavior.
- Browser verification passed at `1440 x 900`, `1280 x 800`, `1024 x 768`, `390 x 844`, and the target `430 x 932` viewport. At each size, progress `0.00`, `0.20`, `0.40`, `0.60`, `0.80`, and `1.00` rendered the V2 canvas with an exact matching QA value, fitted navigation, and no horizontal overflow.

---

# Visual QA — Workbench node enhancements

Date: 2026-07-29

## Scope

Verify the new Masked Edit reference controls, separate Variations outputs,
Image Description node, final-output auto-save toggle, and Clear All Nodes
toolbar action without changing the generator or landing experience.

## Environment

- UI-only local URL: `http://127.0.0.1:3001/workbench`
- Browser: Codex in-app Browser
- Viewports: `1440 x 900` and `390 x 844`
- The normal Cloudflare-backed development server could not start because its
  remote Workers AI proxy is protected by Cloudflare Access and this
  non-interactive environment has no Access service-token credentials. A
  temporary, ignored Vite config stubbed only `cloudflare:workers` for
  client-side visual QA; no generation or save API route was invoked through
  that stub.

## Checks

| Check | Result |
| --- | --- |
| Masked Edit reference input handle | Passed; `Reference image (image)` rendered alongside the base image and prompt inputs |
| Reference guidance field | Passed; accepted dedicated guidance text with GPT Image selected |
| Unsupported reference engines | Passed; Workers AI disabled the guidance field and showed the explicit unsupported-engine explanation |
| Variations separate-output toggle | Passed; enabling four candidates exposed `Variation 1` through `Variation 4` image handles |
| Image Description node | Passed; image input, text output, vision-model selector, disabled-until-run editable description field, and focused helper copy rendered |
| Auto-save final toolbar toggle | Passed; `aria-pressed` changed from false to true and the label changed from `AUTO-SAVE FINAL OFF` to `AUTO-SAVE FINAL ON` |
| Clear All Nodes | Passed; confirmation removed all three QA nodes and disabled the empty-canvas action |
| Mobile toolbar | Passed; both new controls fit inside the `390 x 844` menu without horizontal overflow |
| Browser console | No warnings or errors observed |

## Evidence captured

- `workbench-enhancements-1440x900.png`
- `workbench-enhancements-readable-1440x900-v2.png`
- `workbench-enhancements-390x844.png`
- `workbench-enhancements-menu-390x844.png`

The screenshots are stored in the Codex visualization artifact directory for
this task, outside the repository.

## Discrepancies fixed

- The reference-guidance control now communicates its engine limitation
  instead of silently accepting an input that Workers AI or FLUX Fill would
  ignore.
- Variation-specific handles now participate in downstream cache signatures,
  preventing two different variation ports from sharing a stale downstream
  result.
- Presentation-only variation selection and separate-output toggling no longer
  trigger a paid re-run or duplicate an already auto-saved final image.

## Remaining known deviations

- A live paid GPT Image edit with two uploaded images and a mask was not sent
  during visual QA.
- A real automatic save request was not sent during visual QA. Request
  collection, terminal-output selection, deduplication, and failure handling
  are covered by the workbench regression suite.
- No deployment occurred.

---

# Visual QA - Generator item-field labels and help-bubble placement (WP-3C, R16/R20)

Date: 2026-09-23
Status: **BROWSER PASS DONE 2026-09-23**

## Scope

Task 3C.1 (R16) gives each item field its own visible `<label htmlFor>` (the
implicit `<label>` it replaces had the help `<button>` as its only labelable
child, so the input itself had no accessible label). Task 3C.2 (R20) re-anchors
the item-field help bubble (`.field-help`) to grow up-and-right from its own
label's left edge instead of 210px leftward from the help button, which
`.references-surface`'s `overflow: auto` clipped for the first column's cards.

Verified via static CSS-cascade tracing and the lint/typecheck gates only, per
the controller: the Browser preview cannot serve this branch and has no WebGL.
No dev server, `.dev.vars`, or Browser tool was used; nothing below was observed
in a running browser. Before-measurements are the controller's, from the
equivalent `main` checkout (`app/globals.css` byte-identical to this worktree's).

## Before measurements

`/generator`, item 1, **Item details** open, 1440x900 unless noted.

- R16, `.item-fields > *` first field ("Item type"): `label` computed style
  `{fontSize:11px, fontWeight:650, color:rgb(101,112,105), marginBottom:5px,
  display:flex, gap:6px}`; `fieldBox`/`inputBox` both `{x:247, width:303.328125}`;
  `inputLabels: []` — the R16 defect.
- R20, first help bubble vs. tray: `bubble {x:111.453125, width:210}`,
  `tray {x:240, width:652}`, `inside: false` — the bubble grew 210px leftward and
  was clipped by the tray's `overflow: auto` before reaching `tray.left`.

## R16 - static cascade trace (after-expectation)

The diff changes only the wrapper element (`<label>` -> `<div class="item-field">`),
adds an explicit `<label htmlFor>`, and moves the label row's styling from
`label > span` to `.item-field > .field-label`. No sizing property of
`.item-fields`/`.material-item`/`.items-list` is touched.

| Element | Property | Before | After | Match |
| --- | --- | --- | --- | --- |
| `.field-label` | `display` | `flex` | `flex` (unmodified rule) | Yes |
| `.field-label` | `gap` | `6px` | `6px` (unmodified rule) | Yes |
| `.field-label` | `color` | `rgb(101,112,105)` | same, now from `.item-field > .field-label` (`label > span` no longer matches) | Yes |
| `.field-label` | `font-size` | `11px` | `11px`, same substitution | Yes |
| `.field-label` | `font-weight` | `650` | `650`, same substitution | Yes |
| `.field-label` | `margin-bottom` | `5px` | `5px`, same substitution | Yes |
| wrapper | `fieldBox` | `width:303.33` | unchanged (no sizing property touched; grid-item blockifies identically; `min-width:0` preserved) | Yes, within 0.5px |
| input | `inputBox` | `width:303.33` | unchanged (`.item-fields input` untouched) | Yes, within 0.5px |
| `input#...-role` | `.labels` | `[]` | `["Item type"]` | Yes, fixes defect |
| `.item-fields [id]` | uniqueness | n/a | guaranteed by stable `item.uiKey` | Traced correct |

`.item-fields label > span { font-size: 11px }` is deleted: no `<span>` is a
direct child of a `<label>` in the new markup, confirmed by grep.

## R20 - placement argument (conclusions)

- **Horizontal, all viewports, by construction.** `.field-label` (`position:
  relative`) is the bubble's containing block; `.help-wrap` is `position: static`.
  `left: 0` pins the bubble to `.field-label`'s own left edge; `width: min(210px,
  100%)` caps its width at `.field-label`'s own width — so it can never spill past
  the card's right edge, for any column/card/desktop viewport. Confirmed that
  neither `@media (max-width: 1240px)` (~1183) nor either `@media (max-width:
  1280px)` block (~2347, ~3271) touches `.material-item`/`.items-list`/
  `.item-fields`/`.field-label`/`.help-wrap`/`.field-help`.
- **Vertical (superseded by the fix round below).** `bottom: calc(100% + 6px)`
  grows the bubble upward, and this argument only checked clearance to the
  tray's top. It missed a closer clipping ancestor: the item's own `<details>`.
  `details::details-content { overflow-y: clip }` (globals.css ~798-808) applies
  whether or not the details is `[open]` — the `[open]` rule (~810-814) sets
  `block-size`/`filter`/`opacity` only, never `overflow-y` — so vertical overflow
  is clipped from both paint and hit-testing at that box's edge, well before the
  bubble ever reaches the tray. Item 1's first field has no room *above* that box,
  so its bubble was clipped away entirely; see the fix round.
- **390x844 (phone) — corrected after review.** The phone media query's
  `.generator-shell .field-help` ties on specificity with `.item-fields
  .field-help` but wins by source order for every property it sets. It did not
  set `bottom`, so `.item-fields .field-help`'s `bottom: calc(100% + 6px)` leaked
  through: with `position: fixed` (containing block = viewport) and `top` also
  set, CSS 2.1 §10.6.4 solves a negative `auto` height, collapsing the bubble to
  zero height on phones. Fixed by adding `bottom: auto;` and `transform-origin:
  100% 14px;` (restoring the pre-3C.2 value, which also leaked) to the phone
  block. Full per-property table is in the WP-3C report (outside this repo).
  Phones are not literally unchanged — `bottom`/`transform-origin` are now
  explicit resets rather than silently absent — but the computed result matches
  pre-3C.2 behavior.
- A residual ~24px gap between an independent CSS re-derivation of the first
  card's width and the measured `fieldBox` width affects neither argument (R16: no
  sizing property changed; R20: containment holds regardless of actual width).

## R20 - accordion clip, first bubble invisible on desktop (fix round, 2026-09-23)

The "Vertical" bullet above missed that `.item-fields` lives inside the item's
`<details>`, whose `::details-content` box clips vertical overflow (`overflow-y:
clip`) regardless of `[open]`. The first field's bubble opens upward from
`.field-label` with no field above it to give it room inside that box, so it
sits entirely above the clip line and is removed from paint and hit-testing;
the second field's bubble loses its top ~6px (padding only, text unaffected).

Fix: directly after `.item-fields .field-help`, added
`.item-fields :where(.item-field:first-child) .field-help { bottom: auto; top:
calc(100% + 6px); transform-origin: 0 0; }` (globals.css ~1810-1826), so the
first field's bubble opens downward, into the clip box, instead of upward past
its top. `:where()` holds this at the same (0,2,0) specificity as the rule it
sits next to, so `.generator-shell .field-help` in the `@media (max-width:
760px)` block (also (0,2,0), and later in source order) still wins under 760px
— confirmed by reading both selectors, not just reasoning about them.

**Verification method — static harness, not the running app.** Checked with a
standalone HTML file (`r20-repro.html` / `r20-verify.html`, outside this repo)
that inlines the relevant rules copied verbatim from `app/globals.css` plus the
item-card markup from `app/generator/page.tsx` — no dev server, no `.dev.vars`,
no live app. Because a `file://` path outside the project renders in the
browser pane only as an inert static snapshot (no script execution, no
`elementFromPoint`), the harness was loaded by navigating to a real page and
using `document.open()`/`document.write()` to replace the document with the
harness's markup and styles, which does execute scripts normally.

Per-bubble check used `document.elementFromPoint` at three points on each
bubble's vertical extent (top edge + 2px, middle, bottom edge − 2px, all
horizontally centered) rather than `getBoundingClientRect()` alone, because
`overflow: clip` removes the clipped pixels from hit-testing too, not just
paint — a bounding rect doesn't show that. Run at 1440x900, 1280x900 and
1024x900 (`resize_window`, reset to `desktop` after): identical at all three
widths, since nothing in this card is responsive below the 760px phone
breakpoint the harness doesn't include.

| Bubble | Before fix | After fix (isolated, one bubble shown — matches real `:hover`/`:focus-within`, which only ever shows one at a time) |
| --- | --- | --- |
| 1st field ("Item type") | All 3 points miss (rect fully above the clip line) | All 3 points hit at all 3 widths — **fixed** |
| 2nd field ("Product / model") | `top+2` misses, `middle`/`bottom-2` hit | Unchanged: `top+2` still misses (~6.2px of the bubble's 8px top padding is clipped; text starts well below it and is unaffected) — left as-is per the approved fix scope |
| 3rd field ("Brand") | All 3 points hit | Unchanged — all 3 points hit |

Forcing *all* bubbles visible at once — the harness's own screenshot
convention (`body.force`), not a real state — makes the first bubble's new
downward extent overlap the second bubble's upward extent (both fill the
narrow band between the two fields, from opposite directions), and the later
bubble in DOM order paints on top at equal `z-index`. Isolating each bubble one
at a time (simulating real `:hover`/`:focus-within`, which only one `.help-wrap`
can have at once) confirms this never occurs in the app: the table above is the
isolated result. This is a property of the static harness's all-at-once
convention, not a regression.

This static-harness check is stronger than pure CSS-cascade tracing (it
executes the real cascade and hit-tests real geometry) but is still not the
running app. The live check remains the user's post-merge check, below.

## Live browser pass (2026-09-23)

Environment: `vinext dev` from the main checkout at the merged remediation
(PR #69), Chromium in the Claude browser pane. The sections above were written
before this pass, from the static trace.

- **R16:** passed.
  - The label typography matches the before-measurements.
  - Each field's label gives its input its accessible name ("Item type" and so
    on). Clicking the label text focuses the input.
  - "?" focuses its button and shows the bubble.
  - Ids stay unique when items are added and removed.
- **Found:** the label and input ids were built from each item's random key.
  The server-rendered HTML and the browser's first render therefore disagreed,
  and React logged a hydration mismatch on every `/generator` load. Fixed in the
  follow-up PR: the ids now come from `useId()` plus the card's index, and a
  fresh load logs no mismatch.
- **R20:** passed.
  - Checked with real focus on the live `<details>` accordion, on the first and
    last field of the first card and of the last visible card, at 1440x900,
    1280x800 and 1024x768.
  - All 12 bubbles and all 36 `elementFromPoint` hit-tests (top, middle, bottom)
    landed on the bubble, inside the card.
  - At 390x844 the phone bubble renders at full height with its text (307x46.8 px).
- The two known-gap dialogs from Task 3B.2 remain as recorded in the WP-3B entry
  above.

# Visual QA - Library viewer card morph (shared-element view transition)

Date: 2026-11-01
Status: **PASSED - LOCAL ONLY** (not deployed; user approval pending)

## Scope

Clicking a wheel card on `/` morphs the card into the viewer's image through a
same-document view transition (`wheel-card` / `wheel-viewer` names in
`app/effects.css`, orchestration in `SceneWheelV2.tsx`), and closing morphs the
image back onto the card's rest pose. The scene, the panel field, the nav and
the reference scroll behaviour are untouched; only the viewer's open/close
motion changed, and only when the View Transitions API is present and motion is
on.

## Environment

- Local URL: `http://localhost:3000/` (`npm run dev` from the worktree)
- Browser: in-app Chromium, `document.startViewTransition` with transition types
- Viewports: 800 x 704 desktop (pane size), 375 x 812 mobile emulation
- Method: `--wheel-morph-dur` / `--wheel-morph-out-dur` overridden to 3000ms,
  the `::view-transition-*` animations paused with the Web Animations API and
  stepped to fixed times, screenshots at each step; state read from the DOM
  (`html[data-wheel-viewer]`, `.mc-wheel-card`, `.mc-wheel-viewer`).

## Checks

| Check | Result |
| --- | --- |
| Open morph, desktop: card flies straight from its projected quad to the viewer image | Passed after fix (see below); at 15% the card is already on its line to the image, no arc |
| Panel keyframes during a morphed open | Passed; `document.getAnimations()` lists no `viewer-slide-in` / `viewer-frost-in`, backdrop carries `viewerStatic` |
| Close morph, desktop: image flies back and lands on the 3D card's rest pose | Passed; proxy removed on `finished`, no double image, frost lifts via `mc-fade-out` |
| Open + close, 375 x 812 | Passed; full-width panel, same flight, scroll lock and `inert` released after close |
| Reduced motion (site setting `reduceMotion`) | Passed; `startViewTransition` never called, viewer opens and closes instantly, no proxy mounted |
| `html[data-wheel-viewer]` cleared after every transition | Passed |
| Console errors across all runs | Passed; 0 errors |

## Discrepancies fixed

- **Card arced out past the panel on open.** The viewer panel's own
  `viewer-slide-in` kept running inside the live new capture, so the
  `wheel-card` group's target started off-screen right. Fixed by `viewerStatic`
  (`scene-wheel-v2.module.css`): a viewer opened by a morph runs no keyframes
  of its own; the view transition fades the frost and flies the card.

## Remaining known deviations

- The source 3D card stays drawn in the rail while its copy flies (by design;
  the proxy covers it at the start and the frost covers it after).
- Mid-flight frames of the `matrix3d` interpolation show a slight skew as the
  perspective quad flattens; it reads as the card turning to face the viewer.
- Browser back/forward and the nav wipe are unchanged; the names are unscoped
  but no page wipe can start while the viewer is open (the nav is inside the
  inert track).
- Pre-existing, not touched here: with the site's `reduceMotion` setting on
  (not the OS preference), the viewer's module keyframes still run on a plain
  open; the OS media query is the only thing the module's reduced-motion block
  checks.

## Close landing, round 2 (2026-11-01, user eyeball)

Reported: the returning card moved back OVER the card in front of it in the
deck, sat there for a moment, then the front card popped back in front.

Cause: the `wheel-card` group paints above the whole root snapshot for the
full close, so nearer cards cannot occlude it; then the live proxy (stacked
over the canvas by z-index) painted for a frame or two until React dropped it.

Fixed in e5905f7: the close direction fades the flying card out over the final
stretch (`mc-wheel-depart` / `mc-wheel-land`, 340ms out duration) so the live
canvas, correct occlusion included, shows through where the card lands; the
proxy is hidden synchronously when the transition settles, before the state
update removes it.

Re-checked at 2138 x 1266 on a mid-deck card with a neighbour in front: the
close transition lists exactly those keyframes on the `wheel-card` old/new
images, and at 90% of the flight the deck already shows the card at rest with
the front card in front of it. 0 console errors.

## End-of-close deck flicker, round 3 (2026-11-01, user eyeball)

Reported: the close landing is right, but as the transition ends the whole
deck flickers once.

Measured (MutationObserver plus 4ms polling of canvas size, sticky box, body
overflow and the nav's computed styles across a close): nothing resizes the
canvas. At `finished`, three things changed: `data-wheel-viewer` was removed,
the proxy was hidden then removed from inside `.canvas`, and 16ms later the
nav bar's computed `backdrop-filter` went `none` to `blur(24px)` with its
background returning from opaque to 86% - the page-wipe freeze rule
(`html:active-view-transition .site-navigation`) letting go. Re-enabling a
backdrop filter on a full-width fixed bar over the live WebGL canvas
re-surfaces everything under it for a frame.

Fixed in 422eb09: the freeze rule is now
`html:active-view-transition:not([data-wheel-viewer]) .site-navigation`, so a
morph never touches the bar (the root is held, so only the flying card passes
under it); and the proxy lives in an always-mounted fixed `.morphLayer`
outside `.canvas`, so a morph adds and removes nothing next to the canvas.

Not re-checked live: the pane's page was fully throttled (0 animation frames
per second) when the fix landed, so this round is verified against the
measurement above, not by eye.

## Flash to paper after scrolling, round 4 (2026-11-01, user eyeball)

Reported: the first closes were perfect; after scrolling the rail, a tiny
flash to white at the very end of the close.

Why only when scrolled: the deck is a `position: sticky` box inside the 900vh
track. At scroll 0 its layout and composited positions coincide; scrolled,
they differ, and the frame in which Chrome tears down the root snapshot and
re-presents the live sticky WebGL layer shows page background for one frame.
Chromium also resolves `finished` after the frame that removes the overlay
(blink-dev PSA, "View Transition finished promise timing change"), so any
visible work in that callback lands a frame late.

Fixed in 0fa50fc, structurally: during a morph the root is not captured
(`html[data-wheel-viewer] { view-transition-name: none }`, CSS View
Transitions Level 2; engines that still capture the root keep the held-root
fallback rules), the nav is not captured either, and the viewer is no longer
named - it animates live with its own frost keyframes and stays mounted while
the card flies back. The only snapshot is the card. The close proxy fades
itself out on its own element (`mc-wheel-card-landing`), so it is already
transparent when the overlay lifts; nothing visible depends on `finished`.

Not re-checked live: the pane's page sat under its loading veil at 0
animation frames per second after the hot reload. The new rules are confirmed
present in the page's stylesheets. The user's real-speed close is the check.

## Viewer entrance after the capture redesign, rounds 5-6 (2026-11-01, user eyeball)

Reported, in turn: the panel appeared with no transition; then the frosted
area left of the panel popped in instantly.

Panel (61a592e, 7f04483): sliding the panel moves the image, which is the
card's landing spot, so the panel box stays still and its glass surface
slides in and out on a `::before` sheet; the figure, caption and close button
hold their place. No `isolation` on the panel: it would be a backdrop root and
the sheet's blur would sample nothing.

Frost (a592681): the frost was the image's ancestor, and an ancestor of a
captured element has its opacity ramp ignored for the whole morph (the sheet,
a sibling of the figure, animated fine inside the same element). The frost is
now its own fixed sibling layer under the host, which paints and animates
nothing itself; the caption, close button and (plain path only) the image
fade themselves.

Not re-checked live on my side (pane frozen); the user confirmed the panel
sheet after 61a592e. The frost fade after a592681 is theirs to confirm.

## Frost and caption popping in at landing, round 7 (2026-11-01, measured)

Reported after a592681: the frost and the caption still appeared
instantaneously, the moment the image arrived in the panel.

This round was measured instead of reasoned: a headless Chrome driven over
the DevTools protocol (`scripts/qa/morph-capture.mjs`) screencast the
open and close at real speed, and per-frame brightness of the deck, nav and
panel regions was computed with sharp (`scripts/qa/frame-stats.mjs`). Findings:

- With the root UNCAPTURED (0fa50fc's `view-transition-name: none` on
  `html[data-wheel-viewer]`), the live page's new fixed-layer content - the
  frost, the caption, the close button, and even the nav bar's text - was not
  painted until the transition ended, although their computed opacity ramped
  normally. Deck brightness sat flat through the flight and jumped +23 in one
  frame at the end: exactly the pop reported. Removing every backdrop-filter
  changed nothing, so the filters were not the cause.
- With the root CAPTURED, the live new root image renders the fades frame by
  frame (deck 201 -> 211 -> 218 -> 223 -> 225 -> 227 over the flight), and a
  close at scrollY 3000 fades out with no end-of-transition jump. The scrolled
  flash to white seen in round 4 is explained by the close proxy (paper-backed
  `.thumbCard`) painting opaque for the one frame between the overlay lifting
  and `finished`, which the self-fading proxy from 0fa50fc already removes.
- A captured nav rides its own group above the root image and pops under the
  frost when the overlay lifts (nav band 215.8 -> 234.7 in one step); left
  unnamed during a morph it fades under the frost with the rest.

Fix: the root is captured again (rule removed, comment and guard test
rewritten); `html[data-wheel-viewer] .site-navigation { view-transition-name:
none }` stays. Re-recorded at scrollY 3000 and 0: open and close both fade
gradually, nav included, with no jump at either end.

# Visual QA - Working field, scroll print-in, completion sweep

Date: 2026-11-01
Status: **PASSED - LOCAL ONLY** (not deployed; checked through /dither-lab
and headless Chrome, not through a paid render)

## Scope

Three additive effects on the existing dither / plotter / mono vocabulary:

- **Working field** (603c4df): while a generator render is in flight, the
  `.progress-track` fill and the `.status-pill.working` carry a seeded,
  dithered Velaris field in teal-on-paper (`WorkingField`, palette pinned by
  tests against the live `:root` tokens; white pill text holds 5.97:1).
  Potato mode renders nothing (existing flat look); reduced motion freezes
  one frame; the loop stops when the tab is hidden or the field is off
  screen. Velaris gained `paused` / `frozen` / `maxDpr`; the wordmark menu's
  hover gradient is unchanged (re-checked headless, generator page).
- **Scroll print-in** (f4ac6e7, 2d13d3e): gallery photos below the fold
  dissolve in on their own view timeline (`animation-timeline: view()`,
  `entry 0%` to `entry 60%`, inside `@supports`); photos on screen at mount
  keep the 620ms load dissolve (IntersectionObserver split, decided once per
  photo, `usePrintInLater` / `partitionPrintIn`). Applied to the archive, the
  review-board photo grid and built-board mosaic, and the generator reference
  tray (a named `.mc-print-scope` row timeline; the pane scrolls only at
  1280px and up). Plates moved from `overflow: hidden` to `clip` so the plate
  is not the photo's scroller. 6px tile kept. Reduced motion and potato:
  no animation, no mask.
- **Completion sweep** (ba9548b, 5c5fe9b): after a render's reveal settles
  (`DitherReveal` `onSettled`), one 22%-wide skewed band of light crosses
  the output on `--sweep-dur` 900ms `--sweep-ease` ease-in-out, blended
  `overlay`, once per result, cleared on the next render start so a cancel
  or failure never replays it over the old image. Measured at 40%: +46
  luminance on oak, +23 on pale stone. Off under reduced motion.

## Checks

| Check | Result |
| --- | --- |
| Working field pill + 45% track in /dither-lab (headless, 1440x900) | Passed; dithered teal fill clipped by the percentage span, label readable |
| Field loop while scrolled off screen | Passed; 0 frames, resumes on return (implementer measurement) |
| Wordmark menu hover gradient after the Velaris change | Passed; VENDORS row renders the dithered gradient (headless) |
| Print-in split, synthetic page | Passed; on-screen photos dissolve on the clock, below-fold photos sit on view timelines until scrolled |
| Sweep at ~40% of its pass | Passed; band visible across the stage |
| Reduced motion / potato for all three | Passed (probed headless) |
| Console errors on /generator and /dither-lab | 0 |

## Remaining known deviations

- Not seen in a real render: the generator's working state and sweep were
  verified with the same classes in /dither-lab only.
- Review boards and archive were not measured live (no local data).
- The reference tray prints in only where the pane scrolls (1280px+).

# Visual QA - Reference tray hover loupe

Date: 2026-11-01
Status: **PASSED - LOCAL ONLY** (not deployed; headless Chrome over CDP
against `npm run dev`, real `Input.dispatchMouseEvent` mouse events, one
wood-grain PNG uploaded into the first tray item)

## Scope

`ReferenceLoupe` (app/components/ReferenceLoupe.tsx): one 148px square box
for the whole tray, portalled to `<body>`, moved by `translate3d` from a
single requestAnimationFrame per pointer move (no React render per move).
It magnifies 2.5x from the thumbnail's own loaded object URL as a CSS
background. Edge: 1px `rgba(0,0,0,.2)`; glass: a top-lit inset highlight.
Pure maths in `app/lib/loupe.ts` (16 tests in `tests/loupe.test.mjs`).
No tray behaviour changed: upload, replace, remove and make-primary are untouched.

## Checks

| Check | Result |
| --- | --- |
| Hover thumbnail centre (1440x900) | Passed; box 18px right/below the pointer, crop centred on the pointer |
| Fade-in on `--duration-quick` / `--ease-smooth-out` | Passed; opacity 0.95 at 60ms, 1 at 460ms |
| Crop follows the pointer (move within the image) | Passed; background position and box move together |
| Pointer over pillarbox padding (portrait image) | Passed; hidden |
| Pointer leaves the thumbnail | Passed; hidden (opacity 0, visibility hidden) |
| Scroll while hovering | Passed; hidden |
| Bottom edge (360x590 viewport, pointer 35px from bottom) | Passed; flipped above the pointer, inside the viewport |
| Right-edge flip | Covered by unit tests only (the tray could not be pushed near the right edge at a usable width) |
| Reduced motion (site setting) | Passed; mode `instant`, transition `none` |
| Potato mode | Passed; no loupe element rendered |
| Coarse pointer + touch emulation | Passed; no loupe element rendered |
| Console errors on /generator | 0 in every pass |

## Remaining known deviations

- Not checked in the desktop app's browser pane or on a real touch device.
- Only one thumbnail size (the 1440px layout) was looked at by eye.

# Visual QA - Library veil Bayer dissolve

Date: 2026-11-01
Status: **PASSED - LOCAL ONLY** (not deployed; headless Chrome against
`npm run dev`, which sat on port 3002 because Windows held 3000 and 3001)

## Scope

The Library's first-arrival loading veil now leaves through the site's Bayer
dither dissolve instead of a plain fade. At 100% SceneWheelV2 adds the global
`.mc-veil-dissolve` class (app/effects.css) to `.loadingVeil`. It runs the
shared `mc-bayer-dissolve` keyframes in reverse, with a 6px tile and
`steps(17, end)`, on the new `--veil-dissolve-dur` token (620ms). The cards
snap opaque beneath the veil and print through it, and the counter goes
with it. The veil unmounts on its own `animationend`, with a 1200ms timer
as a fallback. The scroll lock now holds until the veil is gone. The chrome
fade, the dithered thumb row, `RouteReady` and SPA re-entry are unchanged.
Under either reduced-motion source the veil exits at once, and the CSS
strips the mask under both sources as well.

Captured with the new `scripts/qa/veil-capture.mjs`. It starts the
screencast before navigating and stamps the dissolve from inside the page,
because CDP polling lags a busy main thread by hundreds of ms.

## Checks

| Check | Result |
| --- | --- |
| Dissolve, warm dev server (real GPU, ANGLE D3D11) | Passed; 636ms from class to unmount, 99 painted frames, no long tasks; frames show the cards printing through a dot grid and the counter breaking up |
| `prefers-reduced-motion: reduce` (emulated) | Passed; no dissolve class, veil gone at once |
| Site REDUCE MOTION setting (`mc:site-settings:v1`) | Passed; no dissolve class, veil gone at once |
| SPA re-entry (Library to Generator and back) | Passed; veil never mounts, canvas present |
| Computed style mid-dissolve | `mc-bayer-dissolve`, 0.62s, `reverse`, 6px mask tile |

## Remaining known deviations

- The very first load after `npm run dev` starts, while Vite compiles cold,
  stalled the main thread about 330ms just as the veil flipped. The
  `mask-image` steps run on the main thread, so that run skipped the
  dissolve and the veil vanished in one step, as the old opacity fade would
  not have. Warm loads do not stall. A production build was not measured.

## Material inspection tools · November 18, 2026

Local preview at `http://localhost:5177`. Chromium captures at 1440 × 900, 1280 × 800, 1024 × 768 and 390 × 844 cover each feature. The local D1/R2 preview contains four library images from the repository and one archived Wieland primary-bath fixture board with four original reference photos. No paid generation was necessary.

| Feature | Browser checks and fixes | Evidence |
| --- | --- | --- |
| Review Boards → Built boards → Fixture Collage → Inspect sample board | Unpacked the plates with the keyboard, selected a plane, checked its SKU and opened the original photo. Escape restored focus to the drawer. Fixed fallback when WebGL creation fails and checked context loss and reduced motion. The real board has no stored render. The current-versus-stale render branch was exercised using a browser fixture. | [Desktop](../output/playwright/material-features/exploded/unpacked-1440x900.png) · [Mobile](../output/playwright/material-features/exploded/unpacked-390x844.png) · [Reduced motion](../output/playwright/material-features/exploded/reduced-390x844.png) |
| Generator → Reference tray → Raking light | Moved the light by pointer and keyboard and verified that the rendered pixels changed. Switched among three specimens, imported the image and source credit, and checked focus on close. Matched the trigger to the adjacent toolbar control and verified its 44 px touch height. A failed normal-map load showed the static source. | [Desktop](../output/playwright/material-features/raking/raking-light-1440x900.png) · [Mobile](../output/playwright/material-features/raking/raking-light-390x844.png) · [Fallback](../output/playwright/material-features/raking/raking-light-fallback.png) |
| Workbench → Library Pick → Open finish palette atlas | Sampled image pixels, pinned two tones, verified reordering and selected an image through the existing node. Fixed focus restoration and scoped the animation to the image grid. A nine-image fixture verified that the whole-library scan brings a match from the second page onto the first. Checked empty and unreadable images. | [Desktop](../output/playwright/material-features/atlas/atlas-1440.png) · [Mobile](../output/playwright/material-features/atlas/atlas-390.png) · [Reordering](../output/playwright/material-features/atlas/atlas-local-transition-1440.png) |

The exploded positions are schematic because generated boards have no per-object masks. Raking light uses local color, normal and roughness maps from Poly Haven to simulate lighting on three scanned materials. The palette atlas initially ranks loaded images and offers an explicit scan for larger libraries. Browser evidence covers Chromium desktop and mobile emulation.

### Implementation files

- Review board files under `app/components/review-boards/` include `BoardWorkflow.tsx`, `SampleBoard.tsx`, `SampleScene.tsx`, `sample-layout.ts` and `sample-board.module.css`. Geometry regression coverage lives in `tests/autoboard-sample-layout.test.mjs`.
- The generator integration lives in `app/generator/page.tsx`. The viewer uses `app/components/raking-light/RakingLight.tsx`, `surface.ts`, `raking-light.module.css`, `app/lib/raking-light.ts` and the twelve WebP files in `public/raking-light/`. Asset and input checks live in `tests/raking-light.test.mjs`.
- Workbench node files under `app/components/workbench/nodes/` include `libraryPick.tsx`, `FinishPaletteAtlas.tsx`, `finish-palette.ts` and `finish-palette.module.css`. The color tests live in `tests/workbench-finish-palette.test.mjs`. The behavior is recorded in `docs/workbench-interaction-inventory.md`.

### Local verification

| Command | Result |
| --- | --- |
| `npm run dev -- --host localhost --port 5177` | Review Boards, Generator and Workbench served locally |
| `npm run test:transitions` | Full suite passed, 977 of 977 |
| `npm run lint -- --ignore-pattern '.claude/worktrees/**'` | Current checkout passed with 10 warnings and zero errors. This excludes 25 unrelated nested checkouts. |
| `node scripts/typecheck-baseline.mjs` | Passed with the seven existing diagnostics |
| `npm run build` | Local production build passed |
| `git diff --check` | Passed |

The screenshots linked above are local QA artifacts. The production bundle contains the feature code and the twelve CC0 material maps and swatches. The two proposed landing interactions are outside this release.

## Landing swatch fan, glass edges and MAX LUX mark · local review

Preview at `http://localhost:5177/`. The approved recording, extracted frames, and reference contact sheets were available. Chrome also opened the [live Unveil reference](https://unveil.fr/?ref=siteinspire). Captures use the existing local Library photographs, native scroll, and the shipped panel poses as the baseline for these three additions.

| Interaction | Browser result |
| --- | --- |
| Pocket swatch fan | Dragging left or up opens five photographic leaves around a brass pivot. A flick opens them fully before they settle. Tap or keyboard activation holds the fan open for inspection. The compact control sits above the scroll cue. A local CSS override keeps the pin round under the site's square-corner reset. |
| Prismatic edges | The existing panel image shader colors a narrow segment of the leading edge according to its signed angle to the camera. The frozen 1440 × 900 comparison isolated 1,305 pixels changing by more than 12 channel levels between normal and reduced motion. The reduced-motion canvas region matched its prior capture within one channel level. |
| Dimensional monogram | Hover, touch, Enter and Space expose side faces painted by the dropdown’s Velaris shader. The SHB Studio Portal row supplies its palette, seed and fine one-pixel dither. Desktop and mobile rest crops matched the original mark pixel for pixel after correcting a one-pixel clip. Reduced motion produces a stationary ink accent. The Generator retains its static mark. |

### Browser evidence

The 24-state matrix covers progress 0.00, 0.20, 0.40, 0.60, 0.80 and 1.00 at 1440 × 900, 1280 × 800, 1024 × 768 and 390 × 844. Compared panel distribution, crop, alpha, chrome placement, and typography against the current landing baseline and the overview reference. The added fan is the intentional difference in the resting composition. The local catalog repeats four available artworks across the rail, and its application navigation differs from the reference site. Chrome desktop and mobile emulation were used for visual verification.

- [Interactive-state screenshot](../output/playwright/landing-details/landing-preview.png), [mobile fan](../output/playwright/landing-details/fan-open-390.png), and [24-state matrix](../output/playwright/landing-details/scene-matrix.jpg)
- [Original desktop landing](../output/playwright/landing-details/before-1440-p40.png), [live reference capture](../output/playwright/landing-details/reference.png), and [isolated glint comparison](../output/playwright/landing-details/glint/glint-difference-1440-p40.png)
- [Monogram at rest](../output/playwright/monogram-dither/rest-1440.png), [tilted detail](../output/playwright/monogram-dither/dither-detail.png) and [actual menu reference](../output/playwright/monogram-dither/menu.png)

### Files and checks

- `app/components/scene-wheel-v2/` contains the updated `SceneWheelV2.tsx` and `SceneCard.tsx`, plus `PocketSwatchFan.tsx`, `pocket-swatch-fan.module.css`, `swatch-fan-gesture.ts`, and `prism-rim.ts`. The five photographic crops live in `public/swatch-fan/`.
- `app/components/SiteNavigation.tsx` opts the Library into `MaxLuxMark.tsx` and `max-lux-mark.module.css`. The approved vector is shared with the static mark.
- Regression files are `tests/pocket-swatch-fan.test.mjs`, `tests/scene-wheel-prism-rim.test.mjs`, and `tests/max-lux-mark.test.mjs`.
- Commands for this local review include `npm run dev -- --host localhost --port 5177`, `npm run test:transitions`, `npm run lint -- --ignore-pattern '.claude/worktrees/**'`, `node scripts/typecheck-baseline.mjs`, `npm run build`, and `git diff --check`. Browser captures and combined pointer, keyboard, touch and reversible-scroll checks used Playwright in local Chrome.

The final build passed all 1,013 tests. Lint returned zero errors and ten existing warnings, and the TypeScript gate stayed at its seven-diagnostic baseline. The browser matrix reported zero runtime errors. Moving the fan labels to the exposed tips and widening its spread kept all five labels readable at each viewport.

The owner approved publishing the landing with the menu-colored dither replacing the initial solid vermilion. Chrome verified visible chromatic pixels on the tilted side faces at all four widths, pixel-identical resting artwork at desktop and mobile, keyboard and touch activation, and the stationary reduced-motion response. The menu and mark share presets in `app/components/ui/menu-dither.ts`. The static fallback uses `menu-dither-still.webp`, a lossless sample of the same menu shader.

# Visual QA - Render clock, live cost, receipt stamp, slot drop, compare split

Date: 2026-11-11
Status: **PASSED WITH GAPS - LOCAL ONLY** (not deployed, not committed; the
in-app Browser pane against `npm run dev` on port 3000, with every render
answered by a stubbed `fetch` - no OpenAI key is present in this worktree and
no paid call was made)

## Scope

Five elements added to the Generator and Review Boards, with one of them also
in the Workbench:

- **Render clock.** Elapsed `m:ss` beside the working label, `usually m:ss`
  once this browser has a median for the same surface, kind and quality, and
  a 1px rule along the stage's top edge. Generator pill and progress block,
  Review Boards busy button and stage, Workbench Running badge.
- **Live cost.** A pre-render estimate inside Generate, Quick Draft and Final
  Render Now, and inside Render A/B/C, from the Workbench's estimator (now
  `app/lib/image-cost.ts`), with an input/output split line.
- **Receipt stamp.** `DRAFT · LOW · 0:05 · 9 REFS · $0.07` on the stage's
  bottom edge when a render lands, and inline in Generator history rows and
  Review Board render cells.
- **Slot arm-and-develop** (Generator only). The whole reference card is the
  drop target, with armed and over states, and a one-time dissolve on a newly
  added photo.
- **Compare split.** A second render wipes in over the first and leaves a
  draggable divider backed by a native range input.

## Checks

| Check | Result |
| --- | --- |
| Typecheck gate (`node scripts/typecheck-baseline.mjs`) | 7 errors, baseline allows 7 |
| Lint | 0 errors, 11 warnings (none from this change) |
| Full suite (`npm run test:transitions`) | 1,066 passed, 0 failed |
| Clock ticks from a start timestamp, `role="timer"`, not in a live region | Passed (Generator and Review Boards) |
| `usually` note and rule appear only once a typical time exists | Passed |
| Estimate on all paid buttons, in the accessible name, moves with references | Passed |
| Receipt on landing; announced once in the polite log | Passed |
| Failure line only for a request that was sent | Passed after fix |
| Cancel leaves no receipt | Passed |
| Whole-card drop fills only that card; armed on all cards; label on the hovered card | Passed (synthetic drag events) |
| File dropped outside a card is refused, not opened by the browser | Passed |
| Text drag does not arm the cards | Passed |
| Image dragged off the page (a tray thumbnail, the stage render) does not arm the cards, add a copy, or reach the layout box | Passed after fix (synthetic events, plus a real mouse drag in headless Chrome; see below) |
| Second render shows the split; range input drives the clip and divider | Passed |
| "Review prompt" after a compare does not replay the wipe or the receipt | Passed after fix |
| No horizontal overflow, no label/figure overlap at 1440, 1280, 1024, 390 | Passed after fix (Final button at 390) |
| New text at or under 14px, black or `#657069`, no radius | Passed after fix (Final button figure was 16px) |
| Review Boards stage receipt, cell receipts, compare, polite status | Passed (blank local project, stubbed render injected into the renders list) |

## Discrepancies found and fixed

- A validation error raised before the request was sent stamped
  `FAILED · LOW · 0:00` on the stage. A failure receipt now needs a sent
  request, in both the draft/studio and the final path.
- "Review prompt", a cancelled Final and a failed Final replayed the compare
  wipe and the receipt's arrival for a render already on screen.
- A billed response that came back without an image lost its cost in the
  failure line.
- The isolation test's image became the comparison's "previous" image.
- The Final button's split line ran into its label, counted the approved
  draft as a reference (`11 references` against a `10/16` counter), ran under
  the figure at 390px, and its figure inherited the button's 16px.
- The activity log joined two sentences without a full stop.
- The pill lost its time between a render finishing and its draft saving.
- The compare slider announced a bare number; it now carries
  `aria-valuetext`.
- Review Boards announced a failure twice, and stamped `FAILED` for an OK
  response whose body could not be read.
- Chrome puts `Files` on a drag of any `<img>` on the page (headless Chrome
  reported `text/uri-list,text/html,Files` and one file at `dragstart` for a
  tray thumbnail), so dragging a thumbnail or the stage render would have
  armed every card and dropped a copy of itself into the card under the
  pointer. Inferred from those types, not seen end to end. Found after the
  merge with main and fixed in the same PR: a drag that starts on the page
  (it fires `dragstart` in this document; one from outside never does) is
  now ignored by the cards, the stray-drop guard and the layout-reference
  box. A real mouse drag in headless Chrome showed that only
  `pointercancel` reaches the page after `dragstart`, so the flag, which
  `pointermove` and `pointerdown` clear, holds for the whole drag: a file
  drag probed mid-drag armed no card, and one after the drag armed all nine.
  A full drop carrying the image's own file could not be replayed (the
  replay drops the file).

## Remaining known deviations

- No real render was made. The wait, landing, failure and second-render
  states were exercised only against a stubbed response.
- `prefers-reduced-motion` was not emulated in the browser for these
  elements; the reduced-motion branches were checked by reading the code.
- No frame capture was taken for the 620ms dissolve or the 700ms wipe, so the
  "no worse than the landing morph" comparison is not made.
- The Workbench Running badge's clock was not exercised in the browser.
- The pre-render estimate reads high. The shared estimator prices reference
  images at the output rate by design (and the Workbench tests assert it),
  so after calibration the input share is about 3.7 times the real cost; the
  receipt then shows a lower real figure. Left as it was.
- The clock's rule sits directly under the stage's 1px top border, so it can
  read as that border thickening from the left.
- The `0/16` counts update but do not animate.
- The slot element is not in Review Boards: `SlotPhotos.tsx` has no
  drag-and-drop to extend.

---

## Review Boards port (browser pass) · December 4, 2026

The externally developed copy these features were ported from kept its own QA records (live-key runs dated November 19 and December 1, 2026). They describe that tree, not this one, and are not reproduced here. What follows is the only pass made against this repository's code.

Browser pass, 2026-12-04, local preview of this branch (`npm run dev`, Access vars blanked in a git-ignored `.dev.vars`), at 1440 x 900 and 390 x 844. Two projects were used: one staged from a pasted 18-row CSV with non-standard headers, and one blank project with a hand-added item and a photo uploaded through the slot's Upload control. No OpenAI key and no Smartsheet token exist on this machine. Every render request was answered in the page by a `fetch` stand-in for `POST /api/autoboard/projects/:id/boards/:boardId/renders` (13 requests, none reached the dev server; the server log has no `/api/generate` line), and a second guard refused any request to `/api/references/matches` or with `useWebSearch: true` (it never fired).

| Path | What was checked | Evidence |
|---|---|---|
| Review Board → empty state → Import Smartsheet / CSV | With no token the Smartsheet tab says so and offers the CSV tab. A pasted CSV whose headers are `Unit, Space, Product, Division, Model, Count` was mapped without help, the column mapper opened, and five boards were proposed before anything was stored. | [Empty](../output/playwright/review-boards-port/01-empty-state-1440.jpg) · [No token](../output/playwright/review-boards-port/02-import-smartsheet-no-token-1440.jpg) · [Staged CSV](../output/playwright/review-boards-port/03-import-csv-staged-1440.jpg) · [Column mapper](../output/playwright/review-boards-port/04-import-column-mapper-1440.jpg) · [Mobile](../output/playwright/review-boards-port/m05-import-smartsheet-390.jpg) · [Mobile CSV](../output/playwright/review-boards-port/m06-import-csv-390.jpg) |
| Overview → Autofill photos | The free autofill chose the collected photo for 16 of 16 slot rows and touched no row outside a slot; four boards became Ready. The paid search opened its cost statement and was cancelled; nothing was sent. | [After autofill](../output/playwright/review-boards-port/06-overview-after-autofill-1440.jpg) · [Paid search statement](../output/playwright/review-boards-port/32-paid-search-confirm-1440.jpg) |
| Overview → Boards, All slots, Unplaced & hidden; filter box and kind chips | The Material chip and the text filter narrowed the grid; All slots listed every slot with its row tools; Unplaced & hidden listed three contested slots and two unplaced rows. Measured text sizes were 8.4, 10, 11 and 14 px and text colours black, `#657069` and white, with no horizontal scroll at either width. | [Overview](../output/playwright/review-boards-port/33-overview-final-1440.jpg) · [All slots](../output/playwright/review-boards-port/07-all-slots-1440.jpg) · [Unplaced](../output/playwright/review-boards-port/08-unplaced-and-hidden-1440.jpg) · [Mobile overview](../output/playwright/review-boards-port/m03-overview-cards-390.jpg) · [Mobile all slots](../output/playwright/review-boards-port/m04-all-slots-390.jpg) |
| Unplaced & hidden → Use … (slot swap) and Move… | Swapping the kitchen faucet put the other faucet on the slot and listed the first as the substitute. Moving the backsplash tile onto the Primary Bath tile board's accent slot placed it there; it also became a candidate on that room's fixture board, because a move to another room changes the row's room. | [Swap](../output/playwright/review-boards-port/09-slot-swap-1440.jpg) · [Move](../output/playwright/review-boards-port/10-move-item-1440.jpg) |
| + New board (declared board) and Duplicate | A second Material Palette for the same room was refused until given an alternate name; "Kitchen — Alt 1" opened with six open slots and took an existing row from Assign existing. Duplicating the Appliance Collage made a new board with three copied rows and their chosen photos; the original kept its three. | [Dialog](../output/playwright/review-boards-port/11-new-board-dialog-1440.jpg) · [Declared board](../output/playwright/review-boards-port/12-custom-board-drawer-1440.jpg) · [Slot assigned](../output/playwright/review-boards-port/13-custom-board-render-rail-1440.jpg) · [Duplicate dialog](../output/playwright/review-boards-port/21-duplicate-dialog-1440.jpg) · [Duplicate](../output/playwright/review-boards-port/22-duplicate-board-drawer-1440.jpg) |
| Board drawer → 01. Draft, 02. Confirm, 03. Final (stand-in renders) | The render clock counted on the pressed button, the cost line switched to "spends on", and the drawer warned that closing does not stop a render. Each landing stamped its receipt; Confirm sent the draft's id as its layout source and Final sent the confirm's; the second render brought up the compare split. The Sample board opened on the final render with its reference list and Unpack control. | [Rendering](../output/playwright/review-boards-port/14-draft-rendering-clock-1440.jpg) · [Draft](../output/playwright/review-boards-port/15-draft-landed-receipt-1440.jpg) · [Confirm, compare split](../output/playwright/review-boards-port/16-confirm-compare-split-1440.jpg) · [Final](../output/playwright/review-boards-port/17-final-landed-1440.jpg) · [Sample board](../output/playwright/review-boards-port/18-sample-board-1440.jpg) · [Render list](../output/playwright/review-boards-port/34-render-list-final-1440.jpg) · [Mobile](../output/playwright/review-boards-port/m07-render-rail-390.jpg) |
| Board drawer → Open in Generator, Open in Workbench | The Generator asked before replacing its draft, then opened on the board's type with the chosen photo in its slot and the final render as the layout reference. The Workbench opened a new graph with a Collage Board node and an Export node. Neither rendered anything. A render whose image address was not one of this app's stored paths was refused before anything was read. | [Generator](../output/playwright/review-boards-port/19-handoff-generator-1440.jpg) · [Workbench](../output/playwright/review-boards-port/20-handoff-workbench-1440.jpg) |
| Overview → Select all ready → Render selected | The statement named seven paid renders and their estimated total before anything started. Three requests ran at a time, each carrying the chosen style and quality; cards showed Rendering and Queued, then their drafts. In a second run Stop was pressed while three were in flight: those three finished (one stand-in failure was reported on its card), four never started, and exactly three requests were sent. | [Statement](../output/playwright/review-boards-port/24-batch-confirm-1440.jpg) · [Running](../output/playwright/review-boards-port/25-batch-running-1440.jpg) · [Complete](../output/playwright/review-boards-port/26-batch-complete-1440.jpg) · [Stopping](../output/playwright/review-boards-port/27-batch-stopping-1440.jpg) · [Stopped, one failed](../output/playwright/review-boards-port/28-batch-stopped-with-failure-1440.jpg) · [Mobile](../output/playwright/review-boards-port/m02-overview-batch-bar-390.jpg) |
| + New blank project → + Add item → Upload | A hand-added kitchen faucet produced the room's two boards with one slot filled; a PNG uploaded through the slot was stored and chosen, and the drawer asked for one more photo before rendering. | [Add item](../output/playwright/review-boards-port/29-blank-project-add-item-1440.jpg) · [Boards](../output/playwright/review-boards-port/30-blank-project-boards-1440.jpg) · [Uploaded photo](../output/playwright/review-boards-port/31-blank-project-upload-photo-1440.jpg) · [Mobile drawer](../output/playwright/review-boards-port/m01-drawer-390.jpg) |

Not covered by this pass, and not to be read as checked: the live Smartsheet browser and sheet staging, the embedded-image and attachment sync, adding an item to a sheet-backed project (which writes a row into the sheet), the product-link and paid web-search photo tiers against real pages, and real renders. The captures are the Browser pane's 800 x 500 and 390 x 844 images of those viewports. Captures 24 to 28, 30 and m02 predate two layout fixes made during the pass (the card footer's alignment and the render list's wrapping); 33, 34 and m03 show the result.
