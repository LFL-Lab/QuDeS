# Tutorials

The **Tutorials** entry in the sidebar opens a panel on the right. Every tutorial exists in two forms generated
from the same data:

* **Guide me** - an interactive tour on the real screen (game-style): a ring highlights what to click, a card says
  why, and the tour moves on when the app shows the user really did it.
* **Written guide** - the same steps as a readable page with screenshots and short video clips (also at
  `/tutorials/<id>`).

The panel has a context-aware search (see "Search" below): users can describe a problem in their own words.

```
src/tutorials/
  content/<section>.js     the tutorials (pure data, one file per section)  <- what you write
  registry.js              builds + validates the catalog
  engine/                  tour: target lookup, completion detection, overlay (TourRunner)
  panel/                   the panel, the browser (list/search/detail), the written guide
  search/                  embeddings + thesaurus + ranking
e2e/tutorials.spec.js      plays EVERY tutorial through the real tour UI against the real app
e2e/tutorials/             runner.js (the `do` interpreter), setups.js (start states)
scripts/capture-tutorials.mjs   records the screenshots/clips for the written guides
```

## A tutorial file

`content/<section>.js` default-exports a section. Files starting with `_` are ignored (use them for shared helpers).
See `content/getting-started.js` for a complete worked example.

```js
export default {
  id: 'getting-started', order: 1, title: 'Getting started', summary: 'one line',  // order sorts the sections
  tutorials: [ /* tutorial, ... */ ],
}
```

### Tutorial

| field | required | meaning |
|---|---|---|
| `id` | yes | kebab-case, unique in the whole catalog (it is also the media folder name) |
| `title` | yes | what the user achieves, as a task: "Add a wave port" (not "Wave ports") |
| `summary` | yes | one sentence, shown in lists and used by search |
| `level` | yes | `beginner` / `intermediate` / `advanced` |
| `minutes` | yes | honest time for a first-time user |
| `overview` | no | 1-3 sentences: why / when you need this; shown at the top of the written guide |
| `prerequisites` | no | ids of tutorials worth doing first (links in the guide) |
| `related` | no | ids of neighboring tutorials (also offered as "next up" after finishing) |
| `questions` | **yes, 5+** | how a confused user would phrase the need or the problem, in everyday words - the main fuel of the search (below) |
| `keywords` | no | extra words / jargon / abbreviations / synonyms users may type ("jj", "squid", "ETA") |
| `troubleshooting` | recommended | `[{ problem, fix }]`: what the user sees when it goes wrong (their words) and the fix; also searchable |
| `tips` | no | `[string]` "good to know" bullets for the written guide |
| `requires` | no | state the tutorial needs, checked when it starts (below) |
| `setup` | no | **automation only**: names of start-state presets for the e2e run (below) |
| `noAutomation` | no | a string (the reason) to exclude the tutorial from the e2e run; avoid, see below |
| `steps` | yes | array of steps (5-12 is typical; one user action per step) |

### Step

| field | meaning |
|---|---|
| `id` | kebab-case, unique within the tutorial (it names the screenshot) |
| `title` | short imperative: "Click Fine mesh" |
| `text` | what to do and what they will see; 1-3 sentences. Inline markup below |
| `detail` | optional deeper explanation, shown only in the written guide |
| `code` | optional multi-line text block (a file's contents, a command) shown in the written guide as a code block, never in the tour card |
| `tip` | optional one-line callout in the written guide |
| `hint` | shown on the card after 20 s of being stuck |
| `route` | page the step happens on (`'/'`, `'/schematic'`, `'/design'`, `'/design/builder'`, `'/gds4fab'`, `'/simulate'`, `'/simulate/mesh'`, `'/modules'`, `'/modules/epr'`, `'/results'`, `'/tracker'`, `'/hpc'`, `'/knowledge'`). The tour navigates there when the step starts |
| `target` | what to highlight (target spec below); omit for a centered card |
| `placement` | `'auto'` (default) / `'left'` / `'right'` / `'top'` / `'bottom'` side of the target for the card |
| `done` | how the tour knows the step is done (below). Default: a click on the target, or **Next** when there is no target |
| `do` | **what a user does** to finish the step, as automation actions (below). Required for every step that is not "Next" only |
| `clip` | `true` = record a short video of this step for the written guide (use for gestures: drawing, dragging, hovering) |
| `shot` | what the recorded screenshot shows: omitted = the whole window; `'target'` = zoomed on the target; `{ around: spec, pad: px }` = zoomed on another element (e.g. the whole sidebar); `false` = no screenshot |
| `settle` | ms the tour waits after the step is done before moving on (shows a green tick meanwhile). Default 0: the next step appears at once. Use it only when the page needs time to load what the next step points at |

Inline markup in all text: `**bold**` for UI labels the user must find, `` `code` `` for typed values / file names,
`[[Ctrl+Z]]` for keys, `[label](tutorial:other-id)` to link a tutorial. Write US English. No HTML.

### Target spec

* `'css selector'` - first **visible** match.
* `{ sel, text, exact, nth }` - narrow by text / aria-label / title (`exact: true` = whole text must equal), pick the n-th.
* `[spec, spec]` - fallbacks; first that matches wins.

Prefer, in this order: an existing `aria-label` / `role` / `data-testid` / unique class; a `{sel, text}` spec; then add a
**`data-tour="area-thing"`** attribute to the JSX (kebab-case, no behavior change, one-line edit) and target
`'[data-tour="area-thing"]'`. Never target the tour card or the Tutorials panel unless the tutorial is about them.

### `done` (how a step completes) - plain data, exactly one key per object

| condition | true when |
|---|---|
| `{ next: true }` | the user presses **Next** (default for steps without a target) |
| `{ click: true }` / `{ click: spec }` | a click landed on / in the target (or the given element) |
| `{ key: 'Escape' }` / `{ key: { key: 'z', ctrl: true } }` | the key was pressed |
| `{ appear: spec }` / `{ gone: spec }` | the element is on / off the page |
| `{ count: { sel, gte, lte, eq } }` | the number of visible matches |
| `{ grows: spec }` | more matches than when the step began (a row was added) |
| `{ value: { sel, equals \| min \| matches } }` | an input's value (`min` = at least that many characters) |
| `{ changed: spec }` | an input's value differs from when the step began |
| `{ checked: { sel, is: true } }` | a checkbox/radio is (un)checked |
| `{ text: { sel, includes \| matches } }` | an element's text |
| `{ attr: { sel, name, equals } }` | an attribute (`aria-selected`, `aria-pressed`, `data-theme` on `html` ...) |
| `{ route: '/hpc' }` | the URL path starts with this |
| `{ any: [..] }` / `{ all: [..] }` | combinations (clicks/keys stay satisfied once seen) |

**Canvas gestures** (drawing a cut line, placing a port, dragging) produce no DOM click to wait for: complete the step on
what the gesture *changes* - a new list row (`grows`/`appear`), a count, a status text, a `data-` attribute. If the change
is invisible, use `{ next: true }` and say "click Next when you have done it".
Completion that depends only on a `click` must be reachable by that click; a click on a **disabled** button never fires.
Steps whose state is already true when they start are skipped automatically - fine for `route`/`appear`, so give a step
that must wait for the user a condition that is false at the start.

### `do` (the automation script of a step) - what a user does, in order

`{ click: spec }` `{ click: spec, at: [fx, fy] }` (fractional position inside the element, 0..1; for canvases)
`{ click: spec, modifiers: ['Shift'] }` `{ dblclick: spec }` `{ hover: spec }` `{ fill: spec, value }` `{ select: spec, value }` `{ check: spec }` `{ uncheck: spec }`
`{ press: 'Escape' }` (Playwright key names, `'Control+z'`) `{ type: 'text' }` `{ wait: ms }` `{ until: selector, timeout: ms }` (wait for an element, for work of unknown length; default 180 s) `{ goto: '/path' }`
`{ world: [x, y] }` / `{ world: [[x1,y1],[x2,y2]] }` / `{ world: [x,y], double: true }` / `{ world: [x,y], modifiers: ['Control'] }` - click design coordinates (mm, y up)
on the **Simulate** viewer (the practice chip: Q1 at the origin, pads at x +-0.2275 mm, top pad y 0.015..0.105 mm, feed
along y = 0 from x = -1 to -0.45 mm, chip +-1 mm)
`{ drag: spec, from: [fx,fy], to: [fx,fy] }` `{ wheel: spec, dy: -300 }` (mouse wheel over the element, `at: [fx,fy]`, negative dy = zoom in) `{ dialog: 'dismiss' }` (the next native `confirm()`; the default is OK) `{ note: 'text' }`.
A step with only `done: { next: true }` needs no `do`. Native dialogs (`confirm`) cannot be highlighted: say in the text
"a confirmation box appears - click OK"; the runner clicks OK.

### `requires` and `setup`

`requires: [{ check: <done condition>, route, message, tutorial }]` - when the tour starts it goes to `route`, evaluates
`check` and, if false, shows a "Before you start" card with `message` (inline markup; say how to reach the state) and a
**Show me how** button to tutorial id `tutorial`. Typical: the practice chip must be loaded:

```js
requires: [{ route: '/simulate', check: { appear: '.toolbar-status .status-ok' },
  message: 'Load a design first: on **Simulate** click **Open practice design**.', tutorial: 'open-practice-design' }],
```

`setup: ['design-loaded']` is read **only by the automation**: it puts the app into that state before the run starts (so
the run does not have to repeat the prerequisite tutorial). Presets live in `e2e/tutorials/setups.js` (`design-loaded`,
`hpc-mock`, `hpc-connected`); add your own in `e2e/tutorials/setups.<section>.js` (default-export an object of
`async (page, env) => {}` functions; `env.scriptPath` is a private copy of the practice chip). The state a `requires`
describes and the state a `setup` creates must be the same thing.

## Writing good tutorials

* One tutorial = one task a user would search for. Title it as the task. Beginner tutorials 1-4 minutes.
* One real user action per step. Name the control exactly as the UI does, in **bold**. Say what they will see.
* Explain **why** in `overview`/`detail`, not in every step.
* `questions`: 5-6 phrasings a real user would type, NOT paraphrases of the title: symptoms ("my job has been pending
  forever"), goals ("how do I simulate only half the chip"), confusions ("what is the difference between X and Y"),
  mistakes ("the Fine mesh button is grayed out"). First person, lower case, no punctuation needed. Mix vocabularies.
* `troubleshooting`: problems in the user's words; the `fix` names the control and the step to take.
* Be factual: every label, shortcut and message must be copied from the code, never guessed. If the UI
  behaves oddly (a bug), document the real behavior and report it; do not hide it and do not fix the app in a tutorial change.
* Do not describe things the app cannot do. Check the Knowledge docs and the code.

## Running the automation (do this for every tutorial you write)

Never use the real dev servers (5174 / 8767) - tutorials load designs and change saved state. Give yourself unique ports
and an output folder, from `frontend/`:

```
E2E_WEB_PORT=5391 E2E_API_PORT=8991 TUTORIALS=<tutorial-id or section-id,...> npm run test:e2e:isolated -- e2e/tutorials.spec.js --output="$TEMP/pw-<yourname>"
```

A passing run proves, for each step, that the target is visible, the `do` actions satisfy `done`, and the tutorial
reaches "Tutorial complete". Failures name the step and the unmet condition. Catalog rules (ids, links, required
fields) are checked by `npx vitest run src/tutorials` and by the first test of the spec.
Real Qiskit Metal runs (a few seconds per design load); HPC pages use `mockHpc`. Nothing builds or solves in AEDT: for
steps that need that, use the mocked job routes the existing specs use (`e2e/simulate-build.spec.js`) in a setup preset,
or - only if impossible - `noAutomation: 'reason'` (users still get the full tour).

## Media

Screenshots and clips are **generated**, not authored: `node scripts/capture-tutorials.mjs` replays every tutorial,
saves a screenshot per step (with the highlight ring) and clips for `clip: true` steps into
`public/tutorials/media/<tutorial-id>/<step-id>.webp|.webm` plus `manifest.json`. Re-run it after the UI changes.


Capture switches (environment variables, all optional): `TUTORIALS=id,section` limits what is recorded;
`CAPTURE_VIEWPORT=1280x720` window size (default 1280x800; the canvas coordinates of most tutorials were tuned at 1280x720);
`CAPTURE_SLOW=0` turns off the slow cursor (default 1800 ms rest before each click, which makes clips easy to follow but can
stall a few drag-heavy tutorials); `CAPTURE_PACE=0` pause between actions; `CAPTURE_DPR=1` pixel density (default 2, sharper zoomed
screenshots); `CAPTURE_CURSOR=0` no fake cursor; `CAPTURE_VIDEO=0` screenshots only; `CAPTURE_TIMEOUT=ms` per tutorial. A tutorial
that fails to record loses its media (the guide then shows no pictures, nothing breaks): see which with the capture log.
Per step, `shot` chooses what the screenshot shows (see the step table).

## Search

`search/engine.js` ranks tutorials by combining three signals: (1) **meaning** - sentence embeddings from a small offline
model (`scripts/build-search-model.mjs` writes it to `public/tutorials/search-model/`) compared with the title,
summary, `questions`, `troubleshooting` and step text; (2) **concepts** - `search/thesaurus.js` groups words that mean the
same in this app ("grayed out" = "disabled"; "queue" = "pending" = "ETA"); (3) **words** - BM25 with typo tolerance.
Good `questions`/`troubleshooting` entries matter most. A benchmark of real-world phrasings lives in
`search/engine.test.js`; add the phrasings you could not find a tutorial with.
