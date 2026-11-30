// Multi-chip assemblies in the Design tab's document, mirroring backend/services/layout/stack.py.
//
//   doc.stack       [{ id, name, size_x, size_y, thickness, material, flipped, dx, dy, gap }], bottom to top, mm
//   doc.fixtures    [{ id, kind: 'bump' | 'hardstop', shape: 'round' | 'square', x, y, size, chip }], shared frame
//   doc.flux_holes  [{ id, chip, x, y, size, shape }]: holes in a chip's ground plane, in that chip's frame (chip null
//                   for a single chip). A design that is not a stack can have them too.
//   instance.chip   the id of the chip the instance is on, the bottom chip when absent
//
// Each chip is designed in its own frame, looking at its patterned face. A flipped chip has that face towards the chip
// below it, so its frame is the mirror image (about the y axis) of the shared one, in which the fixtures and the
// offsets (dx, dy) are given:
//
//   x_shared = dx - x_chip  (flipped)      x_shared = dx + x_chip  (not flipped)      y_shared = dy + y_chip
//
// A document without a stack is the plain single chip. The keys are present only for an assembly of two chips or more.
import { newInstanceId, removeInstance } from './layoutDoc.js'
import { awayFrom, clearOf, gridPoints, inset, normRect, overlap } from './markerGrid.js'
import {
  BUMP_LAYERS, BUMP_MIN_GAP, BUMP_PADS, bumpChecker, bumpIssueText, bumpPolygon, bumpProblems, cornerZones, groupMargins, minBumpPitch, padsOf, tidyGroups, underbumpRects,
} from './bumpRules.js'

export const CHIP_COLORS = ['#3f8fe0', '#e0508a', '#3fb26f', '#9a6ee0', '#e0803f']
export const MATERIALS = ['silicon', 'sapphire', 'germanium', 'gaas', 'quartz']
// Every size here is the user's: a chip's thickness and its gap to the chip below (the bump height), each bump's,
// hardstop's and flux hole's size and shape, the UBM square, the hardstop clearance and every grid's spacing. Nothing
// is filled in. A new chip has no thickness or gap until one is typed, and the Chip stack panel asks for what is
// missing before anything is placed. The size and shape of the bumps and hardstops come from their Component Builder
// files once the user has drawn them (applyStackParts), and from the panel until then.

// Diameter or side (mm) of every bump and hardstop: the IndiumBump and HardStop files' (applyStackParts), else none.
export const FIXTURE_SIZE = { bump: null, hardstop: null }
export const MARKER_LABEL = { bump: 'indium bump', hardstop: 'hardstop', hole: 'flux hole' }
// The shape of every bump and hardstop when its Component Builder file is drawn (applyStackParts), else none.
export const FIXTURE_SHAPE = { bump: null, hardstop: null }
// The extra parts of every bump and hardstop: shapes of their files with a GDS layer of their own, such as a
// keep-out area. { bump: [{ name, layer, face: 'own' | 'facing', ring: [[x, y] um] }], hardstop }
export const FIXTURE_EXTRAS = { bump: [], hardstop: [] }
// whether the IndiumBump / HardStop file is there (`exists`: it can be edited) and gives the shape (`defined`)
export const PART_STATE = { bump: { exists: false, defined: false }, hardstop: { exists: false, defined: false } }
// the HardStop file's clearance (mm), when it gives one
export const PART_CLEARANCE = { hardstop: null }

// --- The shapes of the bumps and hardstops: two Component Builder files (backend layout/fixture_parts.py) ------------
/** The Component Builder file whose shape every bump or hardstop of a stack has. */
export const PART_FILE = { bump: 'IndiumBump', hardstop: 'HardStop' }

/**
 * Adopts the shapes of the part files for every bump and hardstop, the UBM square and the clearance a design falls
 * back on, and the bump layers.
 *
 * Without a file nothing is set, and the sizes typed in the Chip stack panel are used. Note that this changes the
 * module's FIXTURE_SIZE, FIXTURE_SHAPE, FIXTURE_EXTRAS, PART_STATE, BUMP_PADS, PART_CLEARANCE and BUMP_LAYERS in place.
 *
 * @param {object|null} spec GET /layout/stack-parts: { bump: { size, shape, ubm, layers, extras, exists, defined },
 *   hardstop: { size, shape, clearance, extras, exists, defined } }, lengths in mm. A value is null where there is no
 *   file or the file says nothing.
 */
export function applyStackParts(spec) {
  if (!spec) return
  for (const kind of ['bump', 'hardstop']) {
    const s = spec[kind] ?? {}
    FIXTURE_SIZE[kind] = s.size > 0 ? s.size : null
    FIXTURE_SHAPE[kind] = s.shape === 'round' || s.shape === 'square' ? s.shape : null
    FIXTURE_EXTRAS[kind] = Array.isArray(s.extras) ? s.extras : []
    PART_STATE[kind] = { exists: Boolean(s.exists), defined: Boolean(s.defined) }
  }
  BUMP_PADS.middle = spec.bump?.ubm > 0 ? spec.bump.ubm : null
  PART_CLEARANCE.hardstop = spec.hardstop?.clearance >= 0 && spec.hardstop?.clearance !== null ? spec.hardstop.clearance : null
  if (spec.bump?.layers) Object.assign(BUMP_LAYERS, spec.bump.layers)
}

/** Whether every bump / hardstop has the size and shape of its Component Builder file (drawn by the user). */
export const partShaped = (kind) => Boolean(PART_STATE[kind]?.defined && FIXTURE_SIZE[kind] > 0 && FIXTURE_SHAPE[kind])

/**
 * Makes every bump and hardstop of the stack the size and shape of its part file, and the UBM square the IndiumBump's.
 *
 * @param {object} doc The layout document.
 * @param {object|null} spec The part shapes, as for `applyStackParts`.
 * @returns {{doc: object, changed: string[]}} The new document and what changed, worded for the user. The same
 *   document and no changes when it already matches, or for a single chip.
 */
export function followStackParts(doc, spec) {
  if (!spec || !isStacked(doc) || !(doc.fixtures ?? []).length) return { doc, changed: [] }
  const changed = []
  const fixtures = doc.fixtures.map((f) => {
    const part = spec[f.kind]
    if (!part || !(part.size > 0)) return f
    if (Math.abs(f.size - part.size) < 1e-9 && f.shape === part.shape) return f
    return { ...f, size: part.size, shape: part.shape }
  })
  for (const kind of ['bump', 'hardstop']) {
    const resized = doc.fixtures.filter((f, i) => f.kind === kind && fixtures[i] !== f)
    if (!resized.length) continue
    const plural = resized.length === 1 ? '' : 's'
    changed.push(`${resized.length} ${MARKER_LABEL[kind]}${plural} now ${spec[kind].shape} ${round(spec[kind].size * 1000, 3)} µm`)
  }
  let next = fixtures.some((f, i) => f !== doc.fixtures[i]) ? { ...doc, fixtures } : doc
  const ubm = spec.bump?.ubm
  if (ubm > 0 && next.fixtures.some((f) => f.kind === 'bump') && !(Math.abs(padsOf(next).middle - ubm) <= 1e-9)) {
    next = { ...next, bump_pads: { middle: round(ubm, 9) } }
    changed.push(`UBM squares ${round(ubm * 1000, 3)} µm`)
  }
  const cl = spec.hardstop?.clearance
  if (cl >= 0 && cl !== null && next.fixtures.some((f) => f.kind === 'hardstop') && !(Math.abs(Number(next.hardstop_clearance) - cl) <= 1e-9)) {
    next = { ...next, hardstop_clearance: round(cl, 9) }
    changed.push(`hardstop clearance ${round(cl * 1000, 3)} µm`)
  }
  return { doc: next, changed }
}

/**
 * What the panel starts a kind with: the size and shape of its Component Builder file when there is one, else nothing.
 * The grid's spacing, edge distance and clearance always start empty. Every one is the user's to type (mm).
 */
export const placeDefaults = (kind) => ({
  size: partShaped(kind) ? FIXTURE_SIZE[kind] : null,
  shape: partShaped(kind) ? FIXTURE_SHAPE[kind] : null,
  pitchX: null,
  pitchY: null,
  margin: null,
  clearance: null,
})

/** `place` with the size and shape of the kind's Component Builder file when it has one (they win over what was typed). */
export const placeOf = (place) => (partShaped(place.kind) ? { ...place, size: FIXTURE_SIZE[place.kind], shape: FIXTURE_SHAPE[place.kind] } : place)

const good = (v, min = 0, strict = true) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && (strict ? Number(v) > min : Number(v) >= min)

/** The design's UBM square side (mm: its own, else the IndiumBump file's), or null. */
export const ubmOf = (doc) => (good(padsOf(doc).middle) ? padsOf(doc).middle : null)
/** The design's hardstop clearance (mm: its own, else the HardStop file's; 0 is none), or null. */
export const clearanceOf = (doc) => (good(doc?.hardstop_clearance, 0, false) ? Number(doc.hardstop_clearance) : PART_CLEARANCE.hardstop)
/** The hardstop clearance set (mm, 0: no opening). */
export const setHardstopClearance = (doc, v) => ({ ...doc, hardstop_clearance: round(v, 9) })

/**
 * What must still be set before `place` (placeOf'd) can put down its kind: words for the panel's note ([] when nothing is).
 * `mode`: 'single' (one at a time) or 'grid' (a grid in an area or over the chip). The bumps also need the design's UBM square,
 * the hardstops its clearance; a grid its spacing (not on the predetermined grid / positions), distance from edge (not on the
 * predetermined hardstop positions) and gap to structures.
 */
export function placeMissing(doc, place, mode = 'single') {
  const out = []
  const kind = place.kind
  if (!good(place.size)) out.push(place.shape === 'round' ? 'diameter' : place.shape === 'square' ? 'side' : 'size')
  if (place.shape !== 'round' && place.shape !== 'square') out.push('shape')
  if (kind === 'bump' && ubmOf(doc) === null) out.push('UBM square')
  if (kind === 'hardstop' && clearanceOf(doc) === null) out.push('clearance')
  if (mode === 'grid') {
    const onBumpGrid = kind === 'bump' && place.useGrid // its spacing is the predetermined grid's (asked for below when there is none)
    const onHardstopGrid = kind === 'hardstop' && place.useHardstopGrid && doc.hardstop_grid
    if (kind === 'bump' && place.useGrid && !doc.bump_grid) out.push('predetermined grid')
    if (!onBumpGrid && !onHardstopGrid && !(good(place.pitchX) && good(place.pitchY))) out.push('center spacing')
    if (!onHardstopGrid && !good(place.margin, 0, false)) out.push('distance from edge')
    if (!good(place.clearance, 0, false)) out.push('gap to structures')
  }
  return out
}

/** The chips that still need a size typed: [{ id, what: ['thickness', 'gap'] }] (the gap: every chip but the bottom one). */
export function chipsMissing(doc) {
  if (!isStacked(doc)) return []
  return stackOf(doc).flatMap((c, i) => {
    const what = [...(good(c.thickness) ? [] : ['thickness']), ...(i > 0 && !good(c.gap, 0, false) ? ['gap'] : [])]
    return what.length ? [{ id: c.id, what }] : []
  })
}

const round = (v, d = 6) => Math.round(v * 10 ** d) / 10 ** d

/** The chips of the stack, bottom to top. Empty for a single chip. */
export const stackOf = (doc) => doc.stack ?? []

/** Whether the document is a stack of two chips or more. */
export const isStacked = (doc) => stackOf(doc).length > 1

/** The chip with this id, or null. */
export const chipById = (doc, id) => stackOf(doc).find((c) => c.id === id) ?? null

/** The position of a chip in the stack, bottom first, or -1. */
export const chipIndex = (doc, id) => stackOf(doc).findIndex((c) => c.id === id)

/** The bottom chip's id, or null for a single chip. */
export const bottomChipId = (doc) => stackOf(doc)[0]?.id ?? null

/** The display color of a chip, by its level. */
export const colorOfChip = (doc, id) => CHIP_COLORS[Math.max(0, chipIndex(doc, id)) % CHIP_COLORS.length]

// An airbridge's color on each chip, in the canvas and the 3D view. They stand apart from the chip colors and the gold
// of the metal: red-orange on the bottom chip, mint on the one above, and so on.
export const BRIDGE_COLORS = ['#ff5a36', '#2ee6a6', '#c3f73a', '#b388ff', '#ffd23f']

/** The airbridge color of a chip, by its level. */
export const bridgeColorOf = (doc, id) => BRIDGE_COLORS[Math.max(0, isStacked(doc) ? chipIndex(doc, id) : 0) % BRIDGE_COLORS.length]

/** The chip an instance is on: its own chip when that is in the stack, else the bottom chip. Null for a single chip. */
export const chipOfInstance = (doc, inst) => {
  if (!isStacked(doc)) return null
  if (stackOf(doc).some((c) => c.id === inst.chip)) return inst.chip
  return bottomChipId(doc)
}

// --- Frames ---------------------------------------------------------------------------------------------------------

/** A point of a chip's own frame in the shared frame (mm). */
export const toShared = (chip, [x, y]) => [chip.flipped ? chip.dx - x : chip.dx + x, chip.dy + y]

/** A point of the shared frame in a chip's own frame (mm). */
export const toLocal = (chip, [x, y]) => [chip.flipped ? chip.dx - x : x - chip.dx, y - chip.dy]

// --- Heights --------------------------------------------------------------------------------------------------------

/**
 * The heights of the chips, in mm with z up. The bottom chip's patterned face is at z = 0 when it faces up.
 *
 * @param {object[]} stack The chips, bottom to top.
 * @returns {{id: string, z_bottom: number, z_top: number, z_face: number}[]} Each chip's bottom, top and patterned face.
 */
export function zLayout(stack) {
  let cursor = 0
  return stack.map((chip, i) => {
    // A chip with no thickness typed yet is drawn flat until it has one.
    const thickness = Number(chip.thickness) || 0
    let bottom
    if (i === 0) bottom = chip.flipped ? 0 : -thickness
    else bottom = cursor + (Number(chip.gap) || 0)
    const top = bottom + thickness
    cursor = top
    return { id: chip.id, z_bottom: bottom, z_top: top, z_face: chip.flipped ? bottom : top }
  })
}

// --- The stack ------------------------------------------------------------------------------------------------------

// A new chip takes its size from the chip it starts from. Its thickness and its gap to the chip below are the user's,
// and have no value yet.
const newChip = (id, over = {}) => ({
  id, name: id, size_x: 5, size_y: 3, thickness: null, material: 'silicon', flipped: false, dx: 0, dy: 0, gap: null, ...over,
})

function nextChipId(doc) {
  const taken = new Set(stackOf(doc).map((c) => c.id))
  let n = taken.size + 1
  while (taken.has(`chip${n}`)) n += 1
  return `chip${n}`
}

// The ground fillets that go with `stack`. A single chip's go to the bottom chip of a new stack, their points moved
// into the stack's frame. The fillets of the one chip left of a stack go back to a single chip, with no chip and in its
// own frame. Those of a chip that is gone are dropped.
function filletsFor(list, stack, ids) {
  const isMoved = (c) => c && (c.flipped || Number(c.dx) || Number(c.dy))
  const withPoints = (f, map) => (f.at ? { ...f, at: map(f.at) } : { ...f, within: f.within.map((ring) => ring.map(map)) })
  if (stack.length > 1) {
    const bottom = stack[0]
    const intoStack = (q) => (isMoved(bottom) ? toShared(bottom, q) : q)
    return list.flatMap((f) => {
      if (f.chip) return ids.has(f.chip) ? [f] : []
      return [{ ...withPoints(f, intoStack), chip: bottom.id }]
    })
  }
  const only = stack[0]
  const outOfStack = (q) => (isMoved(only) ? toLocal(only, q) : q)
  return list.flatMap(({ chip, ...f }) => {
    if (!chip) return [f]
    if (only && chip === only.id) return [withPoints(f, outOfStack)]
    return []
  })
}

// The document with `stack` as its stack. The first chip's size is the document's chip, and a stack of one chip is no
// stack.
function withStack(doc, stack) {
  const { stack: _s, fixtures: _f, flux_holes: _h, ground_fillets: _gf, ...rest } = doc
  const ids = new Set(stack.map((c) => c.id))
  // The flux holes of the chips that are left. A single chip's go to the bottom chip of a new stack, and back.
  const holes = (doc.flux_holes ?? [])
    .map((h) => (h.chip == null && stack.length > 1 ? { ...h, chip: stack[0].id } : h))
    .filter((h) => (stack.length > 1 ? ids.has(h.chip) : h.chip == null || h.chip === stack[0]?.id))
    .map((h) => (stack.length > 1 ? h : { ...h, chip: null }))
  if (holes.length) rest.flux_holes = holes
  const fillets = filletsFor(doc.ground_fillets ?? [], stack, ids)
  if (fillets.length) rest.ground_fillets = fillets
  if (stack.length <= 1) {
    const only = stack[0]
    // A single chip has no bumps.
    const { bump_groups: _g, ...plain } = rest
    return {
      ...plain,
      chip: only ? { size_x: only.size_x, size_y: only.size_y } : rest.chip,
      instances: rest.instances.map(({ chip: _c, ...i }) => i),
    }
  }
  const top = stack[stack.length - 1].id
  const fixtures = (doc.fixtures ?? []).filter((f) => ids.has(f.chip) && f.chip !== top)
  const { bump_groups: groups, ...other } = rest
  const kept = tidyGroups(groups, fixtures)
  return {
    ...other,
    chip: { size_x: stack[0].size_x, size_y: stack[0].size_y },
    stack: stack.map((c, i) => (i === 0 ? { ...c, gap: 0 } : c)),
    ...(fixtures.length ? { fixtures } : {}),
    ...(kept.length ? { bump_groups: kept } : {}),
  }
}

// A chip is called by its level in the stack, Level 1 at the bottom and counting up, which follows it when the stack is
// reordered. A name the user gives it is added after the level.

/** The name a chip was given, or '' for none (its id counts as none). */
export function chipOwnName(c) {
  const name = String(c?.name ?? '').trim()
  return name && name !== c.id ? name : ''
}

/** A chip's label, "Level 2" or "Level 2 · readout" with a name of its own. The chip's id when it is not in the stack. */
export function chipLabel(doc, id) {
  const stack = stackOf(doc)
  const i = stack.findIndex((c) => c.id === id)
  if (i < 0) return id
  const name = chipOwnName(stack[i])
  return name ? `Level ${i + 1} · ${name}` : `Level ${i + 1}`
}

/** Starting points for the stack. The components stay on the bottom chip. */
export const PRESETS = [
  { id: 'single', label: 'Single chip', hint: 'One chip' },
  { id: 'flip', label: 'Flip chip', hint: 'A chip face-down (level 2) on the bottom chip (level 1), one bump height above it' },
  { id: 'interposer', label: 'Flip chip on interposer', hint: 'A chip face-down (level 3) on an interposer (level 2) that sits on the bottom chip (level 1)' },
]

/** Which preset the stack matches by its chips and which face down: 'single', 'flip', 'interposer', else 'custom'. */
export function presetOf(doc) {
  if (!isStacked(doc)) return 'single'
  const s = stackOf(doc)
  const down = s.map((c) => Boolean(c.flipped))
  if (s.length === 2 && !down[0] && down[1]) return 'flip'
  if (s.length === 3 && !down[0] && !down[1] && down[2]) return 'interposer'
  return 'custom'
}

/**
 * Starts the stack again from a preset. All components go onto the bottom chip, and the fixtures are dropped.
 *
 * @param {object} doc The layout document.
 * @param {string} preset 'single', 'flip' or 'interposer'. Anything else leaves the document unchanged.
 * @param {object[]|null} [sizes=null] A foundry's own chips from its profile's presets, bottom chip first:
 *   [{ size_x, size_y, thickness? }] (mm). Without them the sizes are worked out from the current chip. A thickness
 *   the profile does not give, and every gap, are left for the user to type.
 * @returns {object} The new document.
 */
export function applyPreset(doc, preset, sizes = null) {
  const base = sizes?.[0] ?? doc.stack?.[0] ?? { size_x: doc.chip.size_x, size_y: doc.chip.size_y }
  const thicknessOf = (k) => (sizes?.[k]?.thickness ? { thickness: sizes[k].thickness } : {})
  const bottom = newChip('chip1', { name: '', size_x: base.size_x, size_y: base.size_y, ...thicknessOf(0) })
  const strip = (d) => ({ ...d, instances: d.instances.map((i) => ({ ...i, chip: bottom.id })), connections: d.connections })
  let stack
  if (preset === 'single') {
    stack = [bottom]
  } else if (preset === 'flip') {
    const flipChip = newChip('chip2', {
      name: '',
      size_x: sizes?.[1]?.size_x ?? base.size_x * 0.8,
      size_y: sizes?.[1]?.size_y ?? base.size_y * 0.8,
      ...thicknessOf(1),
      flipped: true,
    })
    stack = [bottom, flipChip]
  } else if (preset === 'interposer') {
    stack = [
      bottom,
      newChip('chip2', { name: '', size_x: sizes?.[1]?.size_x ?? base.size_x * 0.9, size_y: sizes?.[1]?.size_y ?? base.size_y * 0.9, ...thicknessOf(1) }),
      newChip('chip3', {
        name: '',
        size_x: sizes?.[2]?.size_x ?? base.size_x * 0.7,
        size_y: sizes?.[2]?.size_y ?? base.size_y * 0.7,
        ...thicknessOf(2),
        flipped: true,
      }),
    ]
  } else return doc
  const { fixtures: _f, ...kept } = doc
  return withStack(stack.length > 1 ? strip(kept) : kept, stack.map((c) => ({ ...c, size_x: round(c.size_x, 3), size_y: round(c.size_y, 3) })))
}

/**
 * Sets the number of chips, for a design with no foundry, which may have as many as wanted.
 *
 * Chips are added on top, each facing the other way from the one under it, or taken off the top with their
 * components. A count of 1 makes a single chip again.
 *
 * @param {object} doc The layout document.
 * @param {number|string} n The wanted count, clamped to 1..MAX_CHIPS.
 * @returns {object} The new document.
 */
export function setChipCount(doc, n) {
  const want = Math.max(1, Math.min(MAX_CHIPS, Math.round(Number(n) || 1)))
  if (want === 1) return isStacked(doc) ? applyPreset(doc, 'single') : doc
  let next = doc
  while (stackOf(next).length < want || !isStacked(next)) next = addChip(next).doc
  while (stackOf(next).length > want) next = removeChip(next, stackOf(next)[stackOf(next).length - 1].id)
  return next
}

export const MAX_CHIPS = 8

/**
 * Adds a chip on top of the stack, facing the other way from the chip under it. A single chip becomes a two-chip stack.
 * The new chip's thickness and gap are the user's to type.
 *
 * @param {object} doc The layout document.
 * @returns {{doc: object, id: string}} The new document and the new chip's id.
 */
export function addChip(doc) {
  const stack = isStacked(doc)
    ? stackOf(doc)
    : [newChip('chip1', { name: '', size_x: doc.chip.size_x, size_y: doc.chip.size_y })]
  const top = stack[stack.length - 1]
  const id = nextChipId({ ...doc, stack })
  const chip = newChip(id, { name: '', size_x: top.size_x, size_y: top.size_y, flipped: !top.flipped })
  const base = isStacked(doc) ? doc : { ...doc, instances: doc.instances.map((i) => ({ ...i, chip: stack[0].id })) }
  return { doc: withStack(base, [...stack, chip]), id }
}

/** The document with a patch merged into chip `id`. A document that is not a stack is returned unchanged. */
export function updateChip(doc, id, patch) {
  const stack = stackOf(doc).map((c) => (c.id === id ? { ...c, ...patch } : c))
  return stack.length > 1 ? withStack(doc, stack) : doc
}

/** The document without a chip, its components, their connections and the fixtures that only it carried. */
export function removeChip(doc, id) {
  const stack = stackOf(doc)
  if (!stack.some((c) => c.id === id) || stack.length < 2) return doc
  let next = doc
  for (const i of doc.instances.filter((x) => chipOfInstance(doc, x) === id)) next = removeInstance(next, i.id)
  return withStack(next, stack.filter((c) => c.id !== id))
}

/** The document with a chip moved one place in the stack: `dir` -1 towards the bottom, 1 towards the top. */
export function moveChip(doc, id, dir) {
  const stack = [...stackOf(doc)]
  const i = stack.findIndex((c) => c.id === id)
  const j = i + dir
  if (i < 0 || j < 0 || j >= stack.length) return doc
  ;[stack[i], stack[j]] = [stack[j], stack[i]]
  return withStack(doc, stack)
}

/**
 * Moves an instance to another chip, keeping it where it was over the stack.
 *
 * @param {object} doc The layout document.
 * @param {string} instance The instance.
 * @param {string} chipId The chip to move it to.
 * @returns {{doc: object, outside?: boolean, error?: string}} The new document and whether the instance now lies
 *   outside its chip, or an error while a connection joins it to something on its old chip.
 */
export function setInstanceChip(doc, instance, chipId) {
  const inst = doc.instances.find((i) => i.id === instance)
  if (!inst || !chipById(doc, chipId)) return { doc }
  if (chipOfInstance(doc, inst) === chipId) return { doc }
  if (doc.connections.some((c) => c.a.instance === instance || c.b.instance === instance)) {
    return { doc, error: `${instance} is connected: a connection stays on one chip. Remove its connections first.` }
  }
  // Its place in the new chip's own frame: mirrored for a flipped chip and offset by its dx, dy.
  const from = chipById(doc, chipOfInstance(doc, inst))
  const to = chipById(doc, chipId)
  const [x, y] = toLocal(to, toShared(from, [inst.x, inst.y])).map((v) => round(v))
  const outside = Math.abs(x) > to.size_x / 2 || Math.abs(y) > to.size_y / 2
  // Between a face-up and a face-down chip the frame is mirrored in x. The component is mirrored back (flip y, then
  // turn to 180 minus its angle), so from the top of the stack it looks as it did.
  const pose = Boolean(from.flipped) !== Boolean(to.flipped)
    ? { rotation: round((((180 - Number(inst.rotation || 0)) % 360) + 360) % 360), mirror: !inst.mirror }
    : {}
  return { doc: { ...doc, instances: doc.instances.map((i) => (i.id === instance ? { ...i, chip: chipId, x, y, ...pose } : i)) }, outside }
}

// --- Bumps and hardstops --------------------------------------------------------------------------------------------
function nextFixtureId(doc, kind) {
  const prefix = kind === 'bump' ? 'B' : 'H'
  const taken = new Set((doc.fixtures ?? []).map((f) => f.id))
  let n = 1
  while (taken.has(`${prefix}${n}`)) n += 1
  return `${prefix}${n}`
}

// The document with its fixtures replaced by `list`. The merged underbump groups follow: a member gone or moved to
// another chip leaves its group, and a group left with one bump is dropped.
const withFixtures = (doc, list) => {
  const { fixtures: _f, bump_groups: groups, ...rest } = doc
  const kept = tidyGroups(groups, list)
  return { ...rest, ...(list.length ? { fixtures: list } : {}), ...(kept.length ? { bump_groups: kept } : {}) }
}

// The chip a bump or hardstop stands on: `chip` when there is a chip above it, else the one under the top chip.
function standsOn(stack, chip) {
  const below = stack.slice(0, -1).map((c) => c.id)
  return below.includes(chip) ? chip : below[below.length - 1]
}

/**
 * Adds a bump or hardstop standing on a chip and reaching the chip above it.
 *
 * @param {object} doc The layout document.
 * @param {'bump'|'hardstop'} kind The fixture kind.
 * @param {number} x Shared-frame x (mm).
 * @param {number} y Shared-frame y (mm).
 * @param {string|null} [chip=null] The chip it stands on. Without a chip above it, the chip under the top one.
 * @param {object} [options]
 * @param {number|null} [options.size] Diameter or side (mm). The user's: the fixture is refused without it.
 * @param {string|null} [options.shape] 'round' or 'square'. The user's: the fixture is refused without it.
 * @returns {{doc: object, id?: string, error?: string}} The new document and id, or an error for a missing size or
 *   shape, or for a bump that would break the bump rules (bumpRules.js).
 */
export function addFixture(doc, kind, x, y, chip = null, { size = null, shape = null } = {}) {
  const stack = stackOf(doc)
  if (stack.length < 2) return { doc }
  if (!(size > 0) || (shape !== 'round' && shape !== 'square')) return { doc, error: `Set the ${MARKER_LABEL[kind]}'s size and shape first.` }
  const fixture = {
    id: nextFixtureId(doc, kind),
    kind,
    shape,
    x: round(x),
    y: round(y),
    size,
    chip: standsOn(stack, chip),
  }
  const error = kind === 'bump' ? bumpRefusal(doc, fixture) : null
  if (error) return { doc, error }
  return { doc: withFixtures(doc, [...(doc.fixtures ?? []), fixture]), id: fixture.id }
}

/** The document with a patch merged into fixture `id`, without checking the bump rules. */
export const updateFixture = (doc, id, patch) => withFixtures(doc, (doc.fixtures ?? []).map((f) => (f.id === id ? { ...f, ...patch } : f)))

// --- The bump rules (bumpRules.js) ----------------------------------------------------------------------------------
const bumpsOf = (doc) => (doc.fixtures ?? []).filter((f) => f.kind === 'bump')
const labelIn = (doc) => (id) => chipLabel(doc, id)
// What the rules need of the design besides the bumps: the underbump square sides and the merged groups.
const ruleOpts = (doc) => ({ pads: padsOf(doc), groups: tidyGroups(doc.bump_groups, doc.fixtures) })

/**
 * Why a bump may not be where it is.
 *
 * @param {object} doc The layout document.
 * @param {object} b The bump, in the shared frame.
 * @param {string} [ignore=b.id] The id to leave out of the check, its own when it is already there.
 * @returns {string|null} The reason, or null when it may.
 */
export function bumpRefusal(doc, b, ignore = b.id) {
  return bumpIssueText(bumpChecker(stackOf(doc), bumpsOf(doc), ruleOpts(doc)).check(b, ignore), labelIn(doc))
}

/** The bumps that break the bump rules: Map id to what is wrong. */
export const bumpProblemsOf = (doc) => bumpProblems(stackOf(doc), doc.fixtures, labelIn(doc), ruleOpts(doc))

// Every way the bumps of `doc` break the rules: Map 'bump|zone|chip' or 'bump|gap|other' to the issue.
function issuesOf(doc) {
  const out = new Map()
  const bumps = bumpsOf(doc)
  if (!isStacked(doc) || !bumps.length) return out
  const checker = bumpChecker(stackOf(doc), bumps, ruleOpts(doc))
  for (const b of bumps) {
    for (const z of checker.inZones(b)) out.set(`${b.id}|zone|${z.chip}`, { kind: 'zone', chip: z.chip })
    for (const o of checker.tooNear(b)) out.set(`${b.id}|gap|${o.id}`, { kind: 'gap', id: o.id, gap: o.gap })
  }
  return out
}

/**
 * Accepts a change unless it makes a bump break a bump rule it did not break before.
 *
 * A design that already broke a rule can still be changed in ways that do not make it worse.
 *
 * @param {object} before The document before the change.
 * @param {object} after The changed document.
 * @returns {{doc: object, error?: string}} `after`, or `before` with an error describing the first new problem.
 */
export function checkedChange(before, after) {
  const had = issuesOf(before)
  const fresh = [...issuesOf(after)].filter(([k]) => !had.has(k))
  if (!fresh.length) return { doc: after }
  // Describe it from the side of a bump that changed: "it would be 5 µm from B1" about the bump moved, not about B1.
  const old = new Map(bumpsOf(before).map((b) => [b.id, b]))
  const changed = (id) => old.get(id) !== bumpsOf(after).find((b) => b.id === id)
  const [, issue] = fresh.find(([k]) => changed(k.split('|')[0])) ?? fresh[0]
  return { doc: before, error: bumpIssueText(issue, labelIn(after)) }
}

/** Changes a bump or hardstop (moved, resized, reshaped, put on another chip), refused as `checkedChange` says. */
export function updateFixtureChecked(doc, id, patch) {
  const before = (doc.fixtures ?? []).find((f) => f.id === id)
  if (!before) return { doc }
  const next = updateFixture(doc, id, patch)
  return before.kind === 'bump' || patch.kind === 'bump' ? checkedChange(doc, next) : { doc: next }
}

/** Moves bumps together, e.g. a merged group, by (dx, dy) mm of the shared frame, refused as `checkedChange` says. */
export function moveBumps(doc, ids, dx, dy) {
  const moving = new Set(ids)
  const next = withFixtures(doc, (doc.fixtures ?? []).map((f) => (moving.has(f.id) ? { ...f, x: round(f.x + dx), y: round(f.y + dy) } : f)))
  return checkedChange(doc, next)
}

/**
 * Turns bumps, hardstops and flux holes about their middle.
 *
 * Bumps and hardstops turn in the shared frame about the middle of those, flux holes in their chip's frame about the
 * middle of those. A merged group with any bump selected turns whole, and its x and y margins swap on a quarter turn.
 * Bumps and hardstops move under the bump rules.
 *
 * @param {object} doc The layout document.
 * @param {string[]} ids The markers.
 * @param {number} deg The angle, a multiple of 90 degrees, counter-clockwise seen from the top of the stack.
 * @returns {{doc: object, error?: string}} The new document, or the unchanged one and an error.
 */
export function rotateMarkers(doc, ids, deg) {
  const quarters = ((Math.round(deg / 90) % 4) + 4) % 4
  if (!quarters) return { doc }
  const turn = ([x, y], [cx, cy]) => {
    const [u, v] = [x - cx, y - cy]
    let turned = [v, -u]
    if (quarters === 1) turned = [-v, u]
    else if (quarters === 2) turned = [-u, -v]
    return [round(cx + turned[0]), round(cy + turned[1])]
  }
  const middle = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length]
  const want = new Set(ids)
  for (const g of tidyGroups(doc.bump_groups, doc.fixtures)) if (g.members.some((m) => want.has(m))) g.members.forEach((m) => want.add(m))
  const fixtures = (doc.fixtures ?? []).filter((f) => want.has(f.id))
  const holes = (doc.flux_holes ?? []).filter((h) => want.has(h.id))
  let next = doc
  if (fixtures.length) {
    const c = middle(fixtures.map((f) => [f.x, f.y]))
    const at = new Map(fixtures.map((f) => [f.id, turn([f.x, f.y], c)]))
    next = withFixtures(next, (next.fixtures ?? []).map((f) => (at.has(f.id) ? { ...f, x: at.get(f.id)[0], y: at.get(f.id)[1] } : f)))
    if (quarters % 2 && next.bump_groups?.length) {
      // On a quarter turn a turned group's rectangle reaches as far as before, but across the other axis.
      next = {
        ...next,
        bump_groups: next.bump_groups.map((g) => {
          if (!g.members.every((m) => at.has(m))) return g
          const { margin_x: mx, margin_y: my, ...rest } = g
          return { ...rest, ...(my ? { margin_x: my } : {}), ...(mx ? { margin_y: mx } : {}) }
        }),
      }
    }
  }
  const byChip = new Map()
  for (const h of holes) byChip.set(h.chip ?? '', [...(byChip.get(h.chip ?? '') ?? []), h])
  for (const list of byChip.values()) {
    const c = middle(list.map((h) => [h.x, h.y]))
    for (const h of list) {
      const [x, y] = turn([h.x, h.y], c)
      next = updateHole(next, h.id, { x, y })
    }
  }
  return fixtures.length ? checkedChange(doc, next) : { doc: next }
}

/**
 * The corner zones no bump may reach into, in the frame of the chip the canvas shows.
 *
 * @param {object} doc The layout document.
 * @param {string} frameId The chip whose frame to use.
 * @returns {{chip: string, label: string, rect: number[]}[]} Each zone's chip, that chip's label, and the zone
 *   [x0, y0, x1, y1] (mm).
 */
export function bumpZonesIn(doc, frameId) {
  const frame = chipById(doc, frameId)
  if (!frame || !isStacked(doc)) return []
  return cornerZones(stackOf(doc)).map((z) => ({
    chip: z.chip,
    label: chipLabel(doc, z.chip),
    rect: normRect([...toLocal(frame, [z.rect[0], z.rect[1]]), ...toLocal(frame, [z.rect[2], z.rect[3]])]),
  }))
}

// --- The underbump squares and merged groups ------------------------------------------------------------------------

// The first free merged-group id G1, G2 ... among `groups`.
function nextGroupId(groups) {
  const taken = new Set(groups.map((g) => g.id))
  let n = 1
  while (taken.has(`G${n}`)) n += 1
  return `G${n}`
}

/** Sets the UBM square's side ({ middle } mm), refused as `checkedChange` says, since it counts for the corner zones. */
export function setBumpPads(doc, patch) {
  const middle = patch.middle ?? padsOf(doc).middle
  if (!(middle > 0)) return { doc, error: 'The UBM square must have a positive side.' }
  return checkedChange(doc, { ...doc, bump_pads: { middle: round(middle, 9) } })
}

/** The group a bump is merged in, or null. */
export const groupOfBump = (doc, id) => tidyGroups(doc.bump_groups, doc.fixtures).find((g) => g.members.includes(id)) ?? null

/**
 * Merges the underbumps of some bumps, and of the groups they are in already, into one rectangle per layer.
 *
 * @param {object} doc The layout document.
 * @param {string[]} ids The bumps.
 * @returns {{doc: object, id?: string, error?: string}} The new document and the group's id, or an error when fewer
 *   than two bumps on one chip are given or the merged rectangle would reach into a corner zone.
 */
export function mergeUnderbumps(doc, ids) {
  const bumps = new Map(bumpsOf(doc).map((b) => [b.id, b]))
  const groups = tidyGroups(doc.bump_groups, doc.fixtures)
  const picked = [...new Set(ids)].filter((id) => bumps.has(id))
  if (picked.length < 2) return { doc, error: 'Select two bumps or more to merge their underbumps.' }
  if (new Set(picked.map((id) => bumps.get(id).chip)).size > 1) return { doc, error: 'Only bumps that stand on the same chip can share their underbumps.' }
  const joined = groups.filter((g) => g.members.some((m) => picked.includes(m)))
  const members = [...new Set([...joined.flatMap((g) => g.members), ...picked])]
  const id = joined[0]?.id ?? nextGroupId(groups)
  // The group joined first keeps its margins.
  const next = { ...doc, bump_groups: [...groups.filter((g) => !joined.includes(g)), { id, members, ...groupMargins(joined[0]) }] }
  const checked = checkedChange(doc, next)
  return checked.error ? checked : { doc: checked.doc, id }
}

/**
 * Sets a merged group's margins: how far its rectangles reach past its members' squares on each side, 0 being tight
 * around them.
 *
 * @param {object} doc The layout document.
 * @param {string} id The group.
 * @param {{margin_x?: number, margin_y?: number}} patch The margins (mm).
 * @returns {{doc: object, error?: string}} The new document, or an error when a margin is not a number or is negative
 *   (smaller than the squares), or as `checkedChange` says, since the outer rectangle counts for the corner zones.
 */
export function setGroupMargins(doc, id, patch) {
  const groups = tidyGroups(doc.bump_groups, doc.fixtures)
  const g = groups.find((x) => x.id === id)
  if (!g) return { doc, error: `${id} is not a merged underbump group.` }
  const want = { margin_x: g.margin_x ?? 0, margin_y: g.margin_y ?? 0, ...patch }
  if (!Object.values(want).every((v) => Number.isFinite(v))) return { doc, error: 'The margins must be numbers.' }
  if (Object.values(want).some((v) => v < -1e-9)) return { doc, error: `The rectangles of ${id} cannot be smaller than the squares of its bumps.` }
  const margins = groupMargins({ margin_x: round(Math.max(0, want.margin_x)), margin_y: round(Math.max(0, want.margin_y)) })
  return checkedChange(doc, { ...doc, bump_groups: groups.map((x) => (x === g ? { id: g.id, members: g.members, ...margins } : x)) })
}

/** Splits the groups of some bumps (or groups named in `ids`) again, so every bump has its own squares. */
export function unmergeUnderbumps(doc, ids) {
  const picked = new Set(ids)
  const groups = tidyGroups(doc.bump_groups, doc.fixtures).filter((g) => !g.members.some((m) => picked.has(m)) && !picked.has(g.id))
  const { bump_groups: _g, ...rest } = doc
  return groups.length ? { ...rest, bump_groups: groups } : rest
}

/**
 * The bumps and their underbumps as shapes in one chip's frame, as the build has them (backend stack.bump_shapes).
 *
 * The canvas and its measure tools get them at once this way, before the next build. A bump has one underbump square,
 * or shares its merged group's rectangle.
 *
 * @param {object} doc The layout document.
 * @param {string} frameId The chip whose frame to use.
 * @returns {object[]} [{ id, component (bump or group id), element, layer, subtract, helper, chip, fixture, polygons }].
 */
export function bumpShapesIn(doc, frameId) {
  const frame = chipById(doc, frameId)
  if (!frame || !isStacked(doc)) return []
  const local = (r) => normRect([...toLocal(frame, [r[0], r[1]]), ...toLocal(frame, [r[2], r[3]])])
  const ring = (r) => [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]]
  const shape = (owner, element, poly) => ({
    id: `${owner}:${element}`,
    component: owner,
    element,
    layer: BUMP_LAYERS[element],
    subtract: false,
    helper: false,
    chip: frameId,
    fixture: owner,
    polygons: [[poly]],
  })
  const shapes = []
  // Only the UBM square is a shape; the enclosure outline is a rule.
  for (const u of underbumpRects(doc.fixtures, doc.bump_groups, padsOf(doc))) {
    shapes.push(shape(u.owner, 'underbump', ring(local(u.middle))))
  }
  for (const b of bumpsOf(doc)) {
    const [x, y] = toLocal(frame, [b.x, b.y])
    let outline
    if (b.shape === 'square') outline = ring(local([b.x - b.size / 2, b.y - b.size / 2, b.x + b.size / 2, b.y + b.size / 2]))
    else outline = bumpPolygon(x, y, b.size)
    shapes.push(shape(b.id, 'bump', outline))
  }
  return shapes
}

/**
 * The extra parts of the bumps and hardstops (FIXTURE_EXTRAS; backend stack.fixture_extra_shapes) in one chip's frame.
 *
 * Every part is listed, on whichever chip it is, because the canvas shows them all, x-ray included.
 *
 * @param {object} doc The layout document.
 * @param {string} frameId The chip whose frame to use.
 * @returns {object[]} [{ id, fixture, kind, element, layer, chip (the one it is on), ring: [[x, y] mm] }].
 */
export function fixtureExtrasIn(doc, frameId) {
  const frame = chipById(doc, frameId)
  if (!frame || !isStacked(doc)) return []
  const parts = []
  for (const f of doc.fixtures ?? []) {
    for (const extra of FIXTURE_EXTRAS[f.kind] ?? []) {
      const on = extra.face === 'facing' ? facingChip(doc, f.chip)?.id : f.chip
      if (!on) continue
      parts.push({
        id: `${f.id}:${extra.name}`,
        fixture: f.id,
        kind: f.kind,
        element: extra.name,
        layer: extra.layer,
        chip: on,
        // The part's ring is in um around the fixture's center.
        ring: extra.ring.map(([x, y]) => toLocal(frame, [f.x + x / 1000, f.y + y / 1000])),
      })
    }
  }
  return parts
}

/** The design's predetermined hardstop positions, every crossing of hardstop_grid's lines: [[x, y]] mm, shared frame. */
export function hardstopPositions(doc) {
  const g = doc.hardstop_grid
  if (!g || !Array.isArray(g.x) || !Array.isArray(g.y)) return []
  return g.y.flatMap((y) => g.x.map((x) => [x, y]))
}

/** The predetermined hardstop position nearest (x, y) of the stack's frame, or null when the design has none. */
export function nearestHardstopPosition(doc, [x, y]) {
  const distance = (p) => Math.hypot(p[0] - x, p[1] - y)
  let best = null
  for (const p of hardstopPositions(doc)) {
    if (!best || distance(p) < distance(best)) best = p
  }
  return best
}

/**
 * The design's predetermined hardstop positions in one chip's frame, for the canvas to show. Nothing is placed.
 *
 * The positions are every crossing of the lines in doc.hardstop_grid { x: [...], y: [...] }, in mm of the shared frame.
 *
 * @param {object} doc The layout document.
 * @param {string} frameId The chip whose frame to use.
 * @returns {object[]} [{ id: 'x,y' (shared), x, y (shared), lx, ly (this chip's), size, taken }], where `taken` says
 *   a hardstop stands there already.
 */
export function hardstopGridIn(doc, frameId, size = null) {
  const grid = doc.hardstop_grid
  const frame = chipById(doc, frameId)
  if (!grid || !frame || !isStacked(doc) || !Array.isArray(grid.x) || !Array.isArray(grid.y)) return []
  const placed = (doc.fixtures ?? []).filter((f) => f.kind === 'hardstop')
  const positions = []
  for (const y of grid.y) {
    for (const x of grid.x) {
      const [lx, ly] = toLocal(frame, [x, y])
      const taken = placed.some((f) => Math.abs(f.x - x) < 1e-6 && Math.abs(f.y - y) < 1e-6)
      positions.push({ id: `${round(x)},${round(y)}`, x, y, lx, ly, size: size > 0 ? size : null, taken })
    }
  }
  return positions
}

/** The document without fixture `id`. */
export const removeFixture = (doc, id) => withFixtures(doc, (doc.fixtures ?? []).filter((f) => f.id !== id))

// A function giving fresh ids <prefix><n>, counting on from the highest n already in `list`.
function idMaker(list, prefix) {
  let n = 0
  const re = new RegExp(`^${prefix}(\\d+)$`)
  for (const x of list) {
    const m = re.exec(x.id)
    if (m) n = Math.max(n, Number(m[1]))
  }
  return () => prefix + String(++n)
}

/**
 * Adds many bumps or hardstops at once.
 *
 * @param {object} doc The layout document.
 * @param {'bump'|'hardstop'} kind The fixture kind.
 * @param {number[][]} points Positions in the shared frame (mm).
 * @param {string|null} chip The chip they stand on.
 * @param {object} [options]
 * @param {number} [options.size] Diameter or side (mm).
 * @param {string} [options.shape] 'round' or 'square'.
 * @param {boolean} [options.checked=true] Leave out bumps that would break the bump rules: in a corner zone, or too
 *   near a bump already there or one put down before it. Unchecked, they are added and flagged like any rule-breaker.
 * @returns {{doc: object, ids: string[], refused: {zone: number, gap: number}, reason: string|null}} The new document,
 *   the new ids, how many were left out by each rule, and why the first one was.
 */
export function addFixtures(doc, kind, points, chip, { size = null, shape = null, checked = true } = {}) {
  const stack = stackOf(doc)
  const refused = { zone: 0, gap: 0 }
  if (stack.length < 2 || !points.length) return { doc, ids: [], refused, reason: null }
  if (!(size > 0) || (shape !== 'round' && shape !== 'square')) return { doc, ids: [], refused, reason: `Set the ${MARKER_LABEL[kind]}'s size and shape first.` }
  const on = standsOn(stack, chip)
  const next = idMaker(doc.fixtures ?? [], kind === 'bump' ? 'B' : 'H')
  const checker = kind === 'bump' && checked ? bumpChecker(stack, bumpsOf(doc), ruleOpts(doc)) : null
  let reason = null
  const added = []
  for (const [x, y] of points) {
    const at = { x: round(x), y: round(y) }
    const issue = checker?.check({ kind, shape, ...at, size, chip: on })
    if (issue) {
      refused[issue.kind] += 1
      reason ??= bumpIssueText(issue, labelIn(doc))
      continue
    }
    const fixture = { id: next(), kind, shape, ...at, size, chip: on }
    checker?.add(fixture)
    added.push(fixture)
  }
  const nextDoc = added.length ? withFixtures(doc, [...(doc.fixtures ?? []), ...added]) : doc
  return { doc: nextDoc, ids: added.map((f) => f.id), refused, reason }
}

// --- Flux holes -----------------------------------------------------------------------------------------------------
const withHoles = (doc, list) => {
  const { flux_holes: _h, ...rest } = doc
  return list.length ? { ...rest, flux_holes: list } : rest
}

/**
 * Adds flux holes in a chip's ground plane.
 *
 * @param {object} doc The layout document.
 * @param {string|null} chip The chip, or null for a single chip. An unknown chip of a stack means the bottom chip.
 * @param {number[][]} points Positions in that chip's own frame (mm).
 * @param {object} [options]
 * @param {number|null} [options.size] Side or diameter (mm). The user's: no hole is put down without it.
 * @param {string|null} [options.shape] 'square' or 'round'. The user's: no hole is put down without it.
 * @returns {{doc: object, ids: string[], reason: string|null}} The new document and the new ids. `reason` says why
 *   none were put down.
 */
export function addHoles(doc, chip, points, { size = null, shape = null } = {}) {
  if (!(size > 0) || (shape !== 'round' && shape !== 'square')) return { doc, ids: [], reason: 'Set the flux hole\'s size and shape first.' }
  let on = null
  if (isStacked(doc)) on = chipById(doc, chip) ? chip : bottomChipId(doc)
  const next = idMaker(doc.flux_holes ?? [], 'F')
  const added = points.map(([x, y]) => ({ id: next(), chip: on, x: round(x), y: round(y), size, shape }))
  return { doc: withHoles(doc, [...(doc.flux_holes ?? []), ...added]), ids: added.map((h) => h.id), reason: null }
}

/** The document with a patch merged into flux hole `id`. */
export const updateHole = (doc, id, patch) => withHoles(doc, (doc.flux_holes ?? []).map((h) => (h.id === id ? { ...h, ...patch } : h)))

/** The document without the bumps, hardstops and flux holes `ids`. */
export function removeMarkers(doc, ids) {
  const removed = new Set(ids)
  const fixtures = (doc.fixtures ?? []).filter((f) => !removed.has(f.id))
  const holes = (doc.flux_holes ?? []).filter((h) => !removed.has(h.id))
  return withHoles(withFixtures(doc, fixtures), holes)
}

/**
 * Copies bumps, hardstops and flux holes, shifted by an offset.
 *
 * Each copy goes on the chip its original is on, with its size and shape. All are copied, even a bump that breaks the
 * bump rules, which is then flagged like any rule-breaker (see bumpProblemsOf). Bumps copied from a merged group, two
 * or more of its members, are merged again as a new group with the same margins.
 *
 * @param {object} doc The layout document.
 * @param {string[]} ids The markers.
 * @param {number[]} offset [dx, dy] (mm).
 * @returns {object} { doc, ids, refused, reason }: the new document and the copies' ids. `refused` is always
 *   { zone: 0, gap: 0 }, since nothing is left out.
 */
export function copyMarkers(doc, ids, [dx, dy]) {
  let next = doc
  const made = []
  // Original id to its copy's id.
  const copyOf = new Map()
  const refused = { zone: 0, gap: 0 }
  let reason = null
  for (const id of ids) {
    const marker = markerById(doc, id)
    if (!marker) continue
    const { kind, item } = marker
    const at = [[item.x + dx, item.y + dy]]
    let added
    if (kind === 'hole') added = addHoles(next, item.chip ?? null, at, { size: item.size, shape: item.shape })
    else added = addFixtures(next, kind, at, item.chip ?? null, { size: item.size, shape: item.shape, checked: false })
    next = added.doc
    if (added.ids.length) {
      made.push(added.ids[0])
      copyOf.set(id, added.ids[0])
    }
    if (added.refused) {
      refused.zone += added.refused.zone
      refused.gap += added.refused.gap
      reason ??= added.reason
    }
  }
  // The merged groups come along: a new group of the copies, with the margins of the group they were copied from.
  for (const group of tidyGroups(doc.bump_groups, doc.fixtures)) {
    const members = group.members.map((m) => copyOf.get(m)).filter(Boolean)
    if (members.length < 2) continue
    const id = nextGroupId(next.bump_groups ?? [])
    next = { ...next, bump_groups: [...(next.bump_groups ?? []), { id, members, ...groupMargins(group) }] }
  }
  return { doc: next, ids: made, refused, reason }
}

/** A bump, hardstop or flux hole by id: { item, kind }, or null. */
export function markerById(doc, id) {
  const fixture = (doc.fixtures ?? []).find((f) => f.id === id)
  if (fixture) return { item: fixture, kind: fixture.kind }
  const hole = (doc.flux_holes ?? []).find((h) => h.id === id)
  return hole ? { item: hole, kind: 'hole' } : null
}

// --- Grids ----------------------------------------------------------------------------------------------------------
const chipRectLocal = (c) => [-c.size_x / 2, -c.size_y / 2, c.size_x / 2, c.size_y / 2]
const chipRectShared = (c) => [c.dx - c.size_x / 2, c.dy - c.size_y / 2, c.dx + c.size_x / 2, c.dy + c.size_y / 2]
const sharedRect = (chip, r) => normRect([...toShared(chip, [r[0], r[1]]), ...toShared(chip, [r[2], r[3]])])
const structures = (design, chipId) =>
  (design?.shapes ?? []).filter((s) => (chipId == null || s.chip === chipId) && !s.helper && s.polygons?.length).flatMap((s) => s.polygons)

/**
 * The points of a square lattice inside a rectangle.
 *
 * @param {number[]} rect [x0, y0, x1, y1] (mm), corners in any order.
 * @param {{pitch: number, x?: number, y?: number}} lattice The pitch, and a point (x, y) the lattice passes through (mm).
 * @param {number} [limit=50000] The most points allowed.
 * @returns {number[][]} The points, row by row, rounded to 1e-7 mm.
 * @throws {Error} When there would be more than `limit` points.
 */
export function latticePoints(rect, lattice, limit = 50000) {
  const [x0, y0, x1, y1] = normRect(rect)
  const { pitch: p, x: ox = 0, y: oy = 0 } = lattice
  if (!(p > 0)) return []
  const eps = 1e-9
  const [i0, i1] = [Math.ceil((x0 - ox) / p - eps), Math.floor((x1 - ox) / p + eps)]
  const [j0, j1] = [Math.ceil((y0 - oy) / p - eps), Math.floor((y1 - oy) / p + eps)]
  const count = Math.max(0, i1 - i0 + 1) * Math.max(0, j1 - j0 + 1)
  if (count > limit) throw new Error(`That area has ${count} grid points (more than ${limit}): use a smaller area`)
  const points = []
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) points.push([round(ox + i * p, 7), round(oy + j * p, 7)])
  }
  return points
}

/**
 * Fills an area with a grid of bumps, hardstops or flux holes.
 *
 * Points too near the structures of the build, or to a fixture of the same kind already there, are skipped. A bump
 * grid's pitch must be at least the diameter plus the bump gap. Every size is the user's, and one that is missing
 * gives an { error } saying which.
 *
 * @param {object} doc The layout document.
 * @param {object} design The build, for the structures to keep clear of.
 * @param {object} opts All lengths in mm.
 * @param {string} opts.kind 'bump', 'hardstop' or 'hole'.
 * @param {string|null} opts.on The chip a bump or hardstop stands on, or the chip of the holes (null for a single chip).
 * @param {number[]|null} [opts.area=null] A rectangle in the frame of `opts.frame`, or null for the whole chip (for
 *   bumps and hardstops, where the chip and the one above it overlap).
 * @param {string|null} [opts.frame=null] The chip the canvas shows.
 * @param {number} opts.pitchX Spacing in x.
 * @param {number} [opts.pitchY] Spacing in y, pitchX when left out.
 * @param {number} opts.size Diameter or side.
 * @param {string} opts.shape 'round' or 'square'.
 * @param {number} opts.margin Distance kept from the edges.
 * @param {number} opts.clearance Distance kept from the structures, past the feature's own radius.
 * @param {boolean} [opts.useGrid] Bumps on the design's predetermined lattice (doc.bump_grid).
 * @param {boolean} [opts.useHardstopGrid] Hardstops on the design's predetermined positions (doc.hardstop_grid).
 * @returns {object} { doc, ids, skipped }, for bumps and hardstops also `refused` ({ zone, gap }, the skipped points the
 *   bump rules left out) and `reason`. Or { error }.
 */
export function fillGrid(doc, design, opts) {
  const missing = placeMissing(doc, opts, 'grid')
  if (missing.length) return { error: `Set the ${missing.join(', ')} first.` }
  const { kind, on, area = null, frame = null, size, shape } = opts
  const margin = Number(opts.margin)
  const clearance = Number(opts.clearance)
  // Bumps on the design's predetermined grid use its lattice points, not a grid of their own.
  const lattice = kind === 'bump' && opts.useGrid ? doc.bump_grid ?? null : null
  // Hardstops on the design's predetermined positions take those in the area, whatever the distance from the edge.
  const fixed = kind === 'hardstop' && opts.useHardstopGrid ? hardstopPositions(doc) : null
  if (fixed && !fixed.length) return { error: 'This design has no predetermined hardstop positions' }
  const { pitchX, pitchY = pitchX } = lattice ? { pitchX: lattice.pitch, pitchY: lattice.pitch } : opts
  const keep = clearance + size / 2
  try {
    if (kind === 'hole') {
      const stacked = isStacked(doc)
      const chip = stacked ? chipById(doc, on) : { size_x: doc.chip.size_x, size_y: doc.chip.size_y }
      if (!chip) return { error: 'Pick the chip the holes are in' }
      let rect = inset(chipRectLocal(chip), margin)
      if (area && rect) rect = overlap(rect, normRect(area))
      if (!rect) return { error: 'The area is outside the chip (or nearer its edge than the distance from edge)' }
      const all = gridPoints(rect, pitchX, pitchY)
      const clear = clearOf(structures(design, stacked ? on : null), keep)
      const taken = (doc.flux_holes ?? []).filter((h) => (h.chip ?? null) === (stacked ? on : null)).map((h) => [h.x, h.y])
      const pts = awayFrom(all.filter(clear), taken, Math.min(pitchX, pitchY) / 2)
      const r = addHoles(doc, on, pts, { size, shape })
      return { ...r, skipped: all.length - pts.length }
    }
    const stack = stackOf(doc)
    const i = stack.findIndex((c) => c.id === on)
    if (stack.length < 2 || i < 0 || i === stack.length - 1) return { error: 'Bumps and hardstops stand on a chip that has another one above it' }
    if (kind === 'bump' && Math.min(pitchX, pitchY) < minBumpPitch(size) - 1e-9) {
      const um = (mm) => Math.round(mm * 1e4) / 10
      return { error: BUMP_MIN_GAP > 0 ? `Bumps keep ${um(BUMP_MIN_GAP)} µm apart: a grid of ${um(size)} µm bumps needs a center spacing of at least ${um(minBumpPitch(size))} µm (the diameter plus the gap).` : `Bumps may not overlap: a grid of ${um(size)} µm bumps needs a center spacing of at least ${um(minBumpPitch(size))} µm.` }
    }
    const below = stack[i]
    const above = stack[i + 1]
    let rect = overlap(chipRectShared(below), chipRectShared(above))
    // The predetermined positions are where they are, with no distance from the edge.
    if (rect && !fixed) rect = inset(rect, margin)
    if (area && rect) rect = overlap(rect, sharedRect(chipById(doc, frame) ?? below, area))
    if (!rect) return { error: 'The area is outside where the two chips overlap (or nearer its edge than the distance from edge)' }
    const inRect = ([x, y]) => x >= rect[0] - 1e-9 && x <= rect[2] + 1e-9 && y >= rect[1] - 1e-9 && y <= rect[3] + 1e-9
    let all
    if (fixed) all = fixed.filter(inRect)
    else if (lattice) all = latticePoints(rect, lattice)
    else all = gridPoints(rect, pitchX, pitchY)
    // Keep clear of the structures on both faces the feature touches, in the shared frame.
    const polys = [below, above].flatMap((c) => structures(design, c.id).map((poly) => poly.map((ring) => ring.map((pt) => toShared(c, pt)))))
    const clear = clearOf(polys, keep)
    const taken = (doc.fixtures ?? []).filter((f) => f.kind === kind && f.chip === on).map((f) => [f.x, f.y])
    const pts = awayFrom(all.filter(clear), taken, fixed ? size / 2 : Math.min(pitchX, pitchY) / 2)
    const r = addFixtures(doc, kind, pts, on, { size, shape })
    return { ...r, skipped: all.length - r.ids.length }
  } catch (e) {
    return { error: e.message }
  }
}

// --- What the canvas shows of one chip ------------------------------------------------------------------------------
const mapRings = (polygons, fn) => (polygons ?? []).map((poly) => poly.map((ring) => ring.map(fn)))

/**
 * What the Design canvas shows of one chip, in that chip's frame.
 *
 * The canvas works in one chip's frame. This gives it that chip's document and drawing, plus the x-ray (the metal of
 * the other chips, moved into this chip's frame) and the fixtures, also in this chip's frame.
 *
 * @param {object} doc The layout document.
 * @param {object|null} design The build result.
 * @param {string} activeId The chip shown.
 * @param {object} [options]
 * @param {boolean} [options.topDown=false] Whether the view is seen from the top of the stack.
 * @returns {object} { doc, design, xray, fixtures, underbumps, extras, mirrored, color }. For a single chip only
 *   { doc, design, xray: [], fixtures (the flux holes), mirrored: false, color: null }.
 */
export function chipView(doc, design, activeId, { topDown = false } = {}) {
  const stack = stackOf(doc)
  const active = chipById(doc, activeId)
  const holesOf = (chip) => (doc.flux_holes ?? []).filter((h) => (h.chip ?? null) === chip).map((h) => ({ ...h, kind: 'hole', lx: h.x, ly: h.y }))
  if (stack.length < 2 || !active) return { doc, design, xray: [], fixtures: holesOf(null), mirrored: false, color: null }
  const mine = new Set(doc.instances.filter((i) => chipOfInstance(doc, i) === activeId).map((i) => i.id))
  const viewDoc = {
    ...doc,
    chip: { size_x: active.size_x, size_y: active.size_y },
    instances: doc.instances.filter((i) => mine.has(i.id)),
    connections: doc.connections.filter((c) => mine.has(c.a.instance)),
    terminations: (doc.terminations ?? []).filter((t) => mine.has(t.instance)),
  }
  let viewDesign = design
  if (design) {
    const info = (design.chips ?? []).find((c) => c.name === activeId)
    viewDesign = {
      ...design,
      // The bumps and underbumps as the document has them now, for the measure tools to snap to. The build's own come a
      // moment later.
      shapes: [...(design.shapes ?? []).filter((s) => s.chip === activeId && !s.fixture), ...bumpShapesIn(doc, activeId)],
      ground: (design.ground ?? []).filter((g) => g.chip === activeId),
      components: (design.components ?? []).filter((c) => !c.chip || c.chip === activeId),
      ...(info?.bounds ? { bounds: info.bounds } : { bounds: [-active.size_x / 2, -active.size_y / 2, active.size_x / 2, active.size_y / 2] }),
    }
  }
  const into = (other) => (p) => toLocal(active, toShared(other, p))
  const xray = stack
    .filter((c) => c.id !== activeId)
    .map((other) => {
      const toActive = into(other)
      const everything = (design?.shapes ?? []).filter((s) => s.chip === other.id && !s.fixture && !s.helper && s.polygons?.length)
      const drawn = everything.filter((s) => !s.subtract)
      // Its components, for the measure tools: which one a ruler end on an edge (metal or gap) is on, and whether it
      // can move.
      const snappedTo = new Set((doc.connections ?? []).filter((c) => c.kind === 'snap').map((c) => c.b.instance))
      const own = new Map(doc.instances.filter((i) => (i.chip ?? bottomChipId(doc)) === other.id).map((i) => [i.id, i]))
      // Junction metal is its own layer, kept apart from the base metal (merged into one outline for the view) and drawn
      // over it. A junction's device is drawn dashed, not merged.
      const metal = drawn.filter((s) => s.kind !== 'junction')
      const isDevice = (s) => s.kind === 'junction' && String(s.element).startsWith('device')
      const junctions = drawn.filter((s) => s.kind === 'junction' && !isDevice(s))
      const devices = drawn.filter(isDevice)
      const hx = other.size_x / 2
      const hy = other.size_y / 2
      return {
        chip: other.id,
        label: chipLabel(doc, other.id),
        color: colorOfChip(doc, other.id),
        metal: metal.map((s) => mapRings(s.polygons, toActive)),
        junctions: junctions.map((s) => mapRings(s.polygons, toActive)),
        devices: devices.map((s) => mapRings(s.polygons, toActive)),
        parts: everything.map((s) => ({ component: s.component, polygons: mapRings(s.polygons, toActive) })),
        movable: Object.fromEntries([...own.values()].map((i) => [i.id, { locked: Boolean(i.locked), placed: snappedTo.has(i.id) }])),
        // Its ground plane, whose holes are the gaps: drawn faintly, and snapped to by the measure tools.
        ground: (design?.ground ?? []).filter((g) => g.chip === other.id).map((g) => mapRings(g.polygons, toActive)),
        outline: [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]].map(toActive),
      }
    })
  // The bumps that break the bump rules are drawn as such.
  const problems = bumpProblemsOf(doc)
  const pads = padsOf(doc)
  const fixtures = (doc.fixtures ?? []).map((f) => {
    const [x, y] = toLocal(active, [f.x, f.y])
    // A bump carries its square sizes; a merged group's rectangles are in `underbumps`.
    const bump = f.kind === 'bump' ? { pads } : {}
    const placed = { ...f, ...bump, lx: x, ly: y }
    if (!problems.has(f.id)) return placed
    return { ...placed, problem: problems.get(f.id) }
  })
  // The underbumps in this chip's frame: a bump's own squares, or a merged group's rectangles.
  const local = (r) => normRect([...toLocal(active, [r[0], r[1]]), ...toLocal(active, [r[2], r[3]])])
  const underbumps = underbumpRects(doc.fixtures, doc.bump_groups, pads).map((u) => ({ ...u, middle: local(u.middle), outer: local(u.outer) }))
  return {
    doc: viewDoc,
    design: viewDesign,
    xray,
    fixtures: [...fixtures, ...holesOf(activeId)],
    underbumps,
    extras: fixtureExtrasIn(doc, activeId),
    // Seen from the top, a face-down chip is the mirror image of its own frame.
    mirrored: Boolean(topDown && active.flipped),
    color: colorOfChip(doc, activeId),
  }
}

/** Where a point of a chip's frame is in the shared one, to put a fixture clicked on the canvas where it belongs. */
export const sharedOf = (doc, chipId, p) => {
  const chip = chipById(doc, chipId)
  return chip ? toShared(chip, p) : p
}

// --- Cut-outs opposite a component (backend/services/layout/opposite_cutouts.py) -------------------------------------
//   doc.opposite_cutouts  [{ id, spacing }]: id is an instance or a connection (its route), spacing in mm.
// The metal of the chip facing it across the gap is cleared opposite that component, grown by the spacing on every
// side.

/** The chip whose patterned face looks at this chip's across the gap (the flip chip above a face-up one, and back), or null. */
export function facingChip(doc, chipId) {
  const stack = stackOf(doc)
  const i = chipIndex(doc, chipId)
  if (i < 0) return null
  if (!stack[i].flipped) return stack[i + 1]?.flipped ? stack[i + 1] : null
  return i > 0 && !stack[i - 1].flipped ? stack[i - 1] : null
}

/** The chip an instance, or a connection by its first instance, is on. Null for a single chip or an unknown id. */
export function chipOfItem(doc, id) {
  const inst = doc.instances.find((i) => i.id === id)
  if (inst) return chipOfInstance(doc, inst)
  const conn = doc.connections.find((c) => c.id === id)
  if (!conn) return null
  const first = doc.instances.find((i) => i.id === conn.a.instance)
  return first ? chipOfInstance(doc, first) : null
}

/**
 * A component's plain cut-out opposite, the one the field in the Design tab edits.
 *
 * Beside it, a component may have one cut-out limited to `within`: polygons (mm, shared frame) around a stretch of a
 * resonator, written into the document by hand.
 */
export const oppositeCutoutOf = (doc, id) => (doc.opposite_cutouts ?? []).find((c) => c.id === id && !c.within?.length) ?? null

/**
 * Sets or removes the plain cut-out opposite a component. A cut-out of it limited to `within` polygons, drawn by hand,
 * is left as it is.
 *
 * @param {object} doc The layout document.
 * @param {string} id The instance or connection.
 * @param {number|null} spacing The spacing (mm), or null to remove the cut-out.
 * @param {string[]|null|undefined} parts Only those parts (element names, whose gaps go with them), or null for all of
 *   it. Left out, the parts it had are kept.
 * @returns {object} The new document.
 */
export function setOppositeCutout(doc, id, spacing, parts) {
  const had = oppositeCutoutOf(doc, id)
  const rest = (doc.opposite_cutouts ?? []).filter((c) => c !== had)
  const keptParts = parts === undefined ? had?.parts : parts
  let list = rest
  if (spacing !== null) {
    const cutout = { id, spacing, ...(keptParts?.length ? { parts: keptParts } : {}), ...(had?.fillet ? { fillet: had.fillet } : {}) }
    list = [...rest, cutout]
  }
  const { opposite_cutouts: _old, ...without } = doc
  return list.length ? { ...without, opposite_cutouts: list } : without
}

/**
 * Rounds the corners of every cut-out opposite a component alike, the plain one and one limited to `within`
 * polygons, whose clipped ends are what most want rounding.
 *
 * @param {object} doc The layout document.
 * @param {string} id The instance or connection.
 * @param {number|null} fillet The radius (mm). 0 or null makes the corners sharp.
 * @returns {object} The new document.
 */
export function setCutoutFillet(doc, id, fillet) {
  const list = (doc.opposite_cutouts ?? []).map((c) => {
    if (c.id !== id) return c
    const { fillet: _old, ...rest } = c
    return fillet > 0 ? { ...rest, fillet } : rest
  })
  return { ...doc, opposite_cutouts: list }
}

// --- A pin on the facing chip, right under or over a component -------------------------------------------------------

// A pin with no metal (backend/services/layout/metal_internal/pin_point.py). Its width and gap are the user's.
export const PIN_COMPONENT = 'PinPoint'

/**
 * Adds a pin (PinPoint) on one chip right under or over a point of another chip, seen from the top.
 *
 * @param {object} doc The layout document.
 * @param {string} fromId The chip whose frame `at` is in.
 * @param {number[]} at The point [x, y] (mm).
 * @param {string} chipId The chip the pin goes on.
 * @returns {{doc: object, id: string|null}} The new document and the pin's id, or null when a chip is unknown.
 */
export function addPinAt(doc, fromId, at, chipId, params = {}) {
  const from = chipById(doc, fromId)
  const to = chipById(doc, chipId)
  if (!from || !to) return { doc, id: null }
  const [x, y] = toLocal(to, toShared(from, at)).map((v) => round(v))
  const id = newInstanceId(doc, PIN_COMPONENT)
  // params holds the pin's { width, gap }: Metal strings, those of the CPW that ends at it. They are the user's, typed
  // before the pin is placed.
  const pin = { id, component: PIN_COMPONENT, params: { ...params }, x, y, rotation: 0, mirror: false, chip: chipId }
  return { doc: { ...doc, instances: [...doc.instances, pin] }, id }
}

// --- Rounded ground corners (backend/services/layout/ground_fillets.py) ----------------------------------------------
//   doc.ground_fillets  [{ id, chip, radius, at }]: one corner, radius in mm, at [x, y] mm in the shared frame.
//   A region entry gives `within` instead of a corner: polygons in the shared frame, rounding every corner
//   inside. A single chip's entries have no chip and are in its own frame (chipId null below).

// A point of a chip's own frame in the shared frame and back. For a single chip (null) the frames are the same.
const filletShared = (chip, p) => (chip ? toShared(chip, p) : p)
const filletLocal = (chip, p) => (chip ? toLocal(chip, p) : p)

/**
 * The ground fillets of a chip, in that chip's own frame.
 *
 * @param {object} doc The layout document.
 * @param {string|null} chipId The chip, or null for a single chip.
 * @returns {object[]} The entries, a corner's with its point as `localAt`, a region's with its polygons as `local`.
 */
export function groundFilletsOf(doc, chipId) {
  const chip = chipId ? chipById(doc, chipId) : null
  if (chipId && !chip) return []
  const isOnChip = (f) => (chipId ? f.chip === chipId : !f.chip)
  return (doc.ground_fillets ?? []).filter(isOnChip).map((f) => {
    if (f.at) return { ...f, localAt: filletLocal(chip, f.at) }
    return { ...f, local: f.within.map((ring) => ring.map((p) => filletLocal(chip, p))) }
  })
}

// The first `n` free fillet ids GF1, GF2 ...
const newFilletIds = (doc, n) => {
  const taken = new Set((doc.ground_fillets ?? []).map((f) => f.id))
  const ids = []
  for (let k = 1; ids.length < n; k += 1) {
    if (!taken.has(`GF${k}`)) ids.push(`GF${k}`)
  }
  return ids
}

// Whether two corners coincide, within a nm (1e-6 mm).
const sameAt = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6

// A corner rounded to 1e-7 mm for storage.
const roundAt = (p) => p.map((v) => Math.round(v * 1e7) / 1e7)

/**
 * Rounds ground corners: one entry per corner, or a new radius for an entry already at that corner.
 *
 * @param {object} doc The layout document.
 * @param {string|null} chipId The chip, or null for a single chip.
 * @param {number[][]} points The corners [x, y] (mm) in that chip's own frame.
 * @param {number} radius The radius (mm).
 * @returns {{doc: object, ids: string[]}} The new document and the new entries' ids.
 */
export function addCornerFillets(doc, chipId, points, radius) {
  const chip = chipId ? chipById(doc, chipId) : null
  const isOnChip = (f) => (chipId ? f.chip === chipId : !f.chip)
  let list = [...(doc.ground_fillets ?? [])]
  const shared = points.map((p) => roundAt(filletShared(chip, p)))
  const fresh = shared.filter((at) => !list.some((f) => isOnChip(f) && f.at && sameAt(f.at, at)))
  const ids = newFilletIds(doc, fresh.length)
  list = list.map((f) => (isOnChip(f) && f.at && shared.some((at) => sameAt(f.at, at)) ? { ...f, radius } : f))
  list = [...list, ...fresh.map((at, n) => ({ id: ids[n], ...(chipId ? { chip: chipId } : {}), radius, at }))]
  return { doc: { ...doc, ground_fillets: list }, ids }
}

/**
 * Replaces a region entry, where it stood, by one corner entry per corner it rounds, each with the region's radius.
 *
 * The rounding stays the same, now corner by corner.
 *
 * @param {object} doc The layout document.
 * @param {string} id The region entry.
 * @param {{at: number[]}[]} corners The corners it rounds (mm, shared frame), from the build's report.
 * @returns {{doc: object, ids: string[]}} The new document and the new entries' ids.
 */
export function convertFilletRegion(doc, id, corners) {
  const region = (doc.ground_fillets ?? []).find((f) => f.id === id && f.within)
  if (!region || !corners.length) return { doc, ids: [] }
  const ids = newFilletIds({ ...doc, ground_fillets: (doc.ground_fillets ?? []).filter((f) => f.id !== id) }, corners.length)
  const cornerEntries = (f) => corners.map((c, n) => ({ id: ids[n], ...(f.chip ? { chip: f.chip } : {}), radius: f.radius, at: roundAt(c.at) }))
  const list = (doc.ground_fillets ?? []).flatMap((f) => (f.id === id ? cornerEntries(f) : [f]))
  return { doc: { ...doc, ground_fillets: list }, ids }
}

/**
 * Adds a region ground fillet over a rectangle.
 *
 * @param {object} doc The layout document.
 * @param {string|null} chipId The chip, or null for a single chip.
 * @param {number[]} rect [x0, y0, x1, y1] (mm) in that chip's own frame, corners in any order.
 * @param {number} radius The radius (mm).
 * @returns {{doc: object, id: string}} The new document and the entry's id.
 */
export function addGroundFillet(doc, chipId, rect, radius) {
  const chip = chipId ? chipById(doc, chipId) : null
  const taken = new Set((doc.ground_fillets ?? []).map((f) => f.id))
  let n = 1
  while (taken.has(`GF${n}`)) n += 1
  const x0 = Math.min(rect[0], rect[2])
  const y0 = Math.min(rect[1], rect[3])
  const x1 = Math.max(rect[0], rect[2])
  const y1 = Math.max(rect[1], rect[3])
  const ring = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => filletShared(chip, p).map((v) => Math.round(v * 1e4) / 1e4))
  const id = `GF${n}`
  const entry = { id, ...(chipId ? { chip: chipId } : {}), radius, within: [ring] }
  return { doc: { ...doc, ground_fillets: [...(doc.ground_fillets ?? []), entry] }, id }
}

/** The document with ground fillet `id`'s radius set (mm). */
export const setGroundFilletRadius = (doc, id, radius) => ({ ...doc, ground_fillets: (doc.ground_fillets ?? []).map((f) => (f.id === id ? { ...f, radius } : f)) })

/** The document without ground fillet `id`. */
export function removeGroundFillet(doc, id) {
  const list = (doc.ground_fillets ?? []).filter((f) => f.id !== id)
  const { ground_fillets: _old, ...without } = doc
  return list.length ? { ...without, ground_fillets: list } : without
}

// --- Hand-applied ground patches (backend/services/layout/ground_patches.py) -----------------------------------------
//   doc.ground_patches  [{ id, chip?, kind: 'cut' | 'fill', polygon, rule?, note? }], polygon in mm of the shared frame.
//   A single chip's patches have no chip and are in its own frame.

/** The ground patches of a chip (null for a single chip), each with its polygon in that chip's own frame as `local`. */
export function groundPatchesOf(doc, chipId) {
  const chip = chipId ? chipById(doc, chipId) : null
  return (doc.ground_patches ?? [])
    .filter((p) => (chipId ? p.chip === chipId : !p.chip))
    .map((p) => ({ ...p, local: chip ? p.polygon.map((q) => toLocal(chip, q)) : p.polygon }))
}

/**
 * Adds a ground patch.
 *
 * @param {object} doc The layout document.
 * @param {string|null} chipId The chip, or null for a single chip.
 * @param {'cut'|'fill'} kind Whether the patch cuts or fills ground.
 * @param {number[][]} polygon The outline (mm) in that chip's own frame.
 * @param {string|null} [rule=null] The DRC rule it answers, stored when given.
 * @param {string|null} [note=null] A note, stored when given.
 * @returns {{doc: object, id: string}} The new document and the patch's id.
 */
export function addGroundPatch(doc, chipId, kind, polygon, rule = null, note = null) {
  const chip = chipId ? chipById(doc, chipId) : null
  const taken = new Set((doc.ground_patches ?? []).map((p) => p.id))
  let n = 1
  while (taken.has(`GP${n}`)) n += 1
  const id = `GP${n}`
  const shared = polygon.map((q) => (chip ? toShared(chip, q) : q).map((v) => Math.round(v * 1e9) / 1e9))
  const entry = { id, ...(chip ? { chip: chipId } : {}), kind, polygon: shared, ...(rule ? { rule } : {}), ...(note ? { note } : {}) }
  return { doc: { ...doc, ground_patches: [...(doc.ground_patches ?? []), entry] }, id }
}

/** The document without ground patch `id`. */
export function removeGroundPatch(doc, id) {
  const list = (doc.ground_patches ?? []).filter((p) => p.id !== id)
  const { ground_patches: _old, ...without } = doc
  return list.length ? { ...without, ground_patches: list } : without
}
