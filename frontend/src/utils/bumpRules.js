// The indium bumps of a chip stack and their rules, mirroring backend/services/layout/stack.py. Every length here is
// in mm.
//
// A round bump becomes geometry as a regular polygon of BUMP_VERTICES vertices on its circle. Its size is the user's:
// there is no built-in one, only the Chip stack panel or the IndiumBump shape the user drew in the Component Builder.
//
// The rules are the design's foundry's (utils/foundry.js bumpRulesOf, set here with setBumpRules). With no foundry
// there are none. No part of a bump may reach into the BUMP_CORNER_ZONE square in any corner of any chip of the
// stack. All chips count, because a bump touches two chips and they can differ in size. Two bumps between the same
// chips keep BUMP_MIN_GAP apart, edge to edge. A rule of 0 is not checked.
//
// Placing a bump that breaks a rule is refused. Bumps that break a rule are reported, never changed.
// Bumps are { id, x, y, size, shape: 'round' | 'square', chip } in the shared frame. Hardstops and flux holes
// have no such rules.

// The least space between two bumps, edge to edge: the foundry's, or 0 for not checked.
export let BUMP_MIN_GAP = 0
// The side of the square in each corner of a chip that no bump may reach into, or 0 for none.
export let BUMP_CORNER_ZONE = 0

/**
 * Use these bump rules from now on.
 *
 * @param {{min_gap?: number, corner_zone?: number}|null} rules The foundry's rules in mm (utils/foundry.js
 *   bumpRulesOf). A missing or invalid rule becomes 0, which is not checked.
 */
export function setBumpRules(rules) {
  BUMP_MIN_GAP = Math.max(Number(rules?.min_gap) || 0, 0)
  BUMP_CORNER_ZONE = Math.max(Number(rules?.corner_zone) || 0, 0)
}
// A round bump is a regular polygon of this many vertices wherever it becomes geometry.
export const BUMP_VERTICES = 64
// Side of the underbump square (under-bump metallization, UBM) centered under each bump. A design sets its own in
// doc.bump_pads.middle; otherwise the IndiumBump file's is set here by stackDoc.applyStackParts. It stays null until
// the user types one.
export const BUMP_PADS = { middle: null }
// GDS layer of each shape of a bump in the built design when the IndiumBump component file names none, as in the
// backend's table.
export const BUMP_LAYERS = { bump: 71, underbump: 72 }
// What each rule is measured on. 'circle' is the bump itself. 'outer' is its UBM square, or for the corner zones its
// merged group's rectangle. Neighboring squares may overlap, since the gap is measured between the circles.
export const BUMP_GAP_OUTLINE = 'circle'
export const BUMP_ZONE_OUTLINE = 'outer'

const EPS = 1e-9

// mm to um, rounded to 0.1 um.
const um = (mm) => Math.round(mm * 1e4) / 10

/**
 * A round bump's outline.
 *
 * @param {number} x Center x (mm).
 * @param {number} y Center y (mm).
 * @param {number} size Diameter (mm).
 * @returns {number[][]} The regular BUMP_VERTICES-gon with its vertices on the circle.
 */
export function bumpPolygon(x, y, size) {
  const radius = size / 2
  return Array.from({ length: BUMP_VERTICES }, (_, k) => [
    x + radius * Math.cos((2 * Math.PI * k) / BUMP_VERTICES),
    y + radius * Math.sin((2 * Math.PI * k) / BUMP_VERTICES),
  ])
}

/**
 * The corner squares of every chip of the stack, in the shared frame.
 *
 * @param {object[]|null} stack The chips, each with `id`, `dx`, `dy`, `size_x` and `size_y` (mm).
 * @returns {{chip: string, rect: number[]}[]} Four zones per chip, each rect [x0, y0, x1, y1] (mm).
 */
export function cornerZones(stack) {
  const side = BUMP_CORNER_ZONE
  if (!(side > 0)) return []
  return (stack ?? []).flatMap((chip) => {
    const x0 = chip.dx - chip.size_x / 2
    const x1 = chip.dx + chip.size_x / 2
    const y0 = chip.dy - chip.size_y / 2
    const y1 = chip.dy + chip.size_y / 2
    const corners = [
      [x0, y0, x0 + side, y0 + side],
      [x1 - side, y0, x1, y0 + side],
      [x1 - side, y1 - side, x1, y1],
      [x0, y1 - side, x0 + side, y1],
    ]
    return corners.map((rect) => ({ chip: chip.id, rect }))
  })
}

const isSquare = (b) => b.shape === 'square'

/**
 * The distance from a bump's footprint to a rectangle.
 *
 * @param {object} b The bump.
 * @param {number[]} rect [x0, y0, x1, y1] (mm).
 * @returns {number} The distance (mm). Zero or less when they touch or overlap.
 */
export function toRect(b, rect) {
  const half = b.size / 2
  const outsideX = Math.max(rect[0] - b.x, 0, b.x - rect[2])
  const outsideY = Math.max(rect[1] - b.y, 0, b.y - rect[3])
  if (!isSquare(b)) return Math.hypot(outsideX, outsideY) - half
  if (outsideX > half || outsideY > half) return Math.hypot(Math.max(outsideX - half, 0), Math.max(outsideY - half, 0))
  return Math.max(outsideX, outsideY) - half
}

/**
 * The space between two bumps, edge to edge.
 *
 * @param {object} a The first bump.
 * @param {object} b The second bump.
 * @returns {number} The gap (mm). Negative when they overlap.
 */
export function bumpGap(a, b) {
  const dx = Math.abs(a.x - b.x)
  const dy = Math.abs(a.y - b.y)
  const halfA = a.size / 2
  const halfB = b.size / 2
  if (!isSquare(a) && !isSquare(b)) return Math.hypot(dx, dy) - halfA - halfB
  if (isSquare(a) && isSquare(b)) {
    const gapX = dx - halfA - halfB
    const gapY = dy - halfA - halfB
    if (gapX > 0 || gapY > 0) return Math.hypot(Math.max(gapX, 0), Math.max(gapY, 0))
    return Math.max(gapX, gapY)
  }
  const [square, round] = isSquare(a) ? [a, b] : [b, a]
  const half = square.size / 2
  return toRect(round, [square.x - half, square.y - half, square.x + half, square.y + half])
}

const squareRect = (x, y, side) => [x - side / 2, y - side / 2, x + side / 2, y + side / 2]

const bbox = (rects) => [
  Math.min(...rects.map((r) => r[0])),
  Math.min(...rects.map((r) => r[1])),
  Math.max(...rects.map((r) => r[2])),
  Math.max(...rects.map((r) => r[3])),
]

const rectsOverlap = (r, s) => Math.min(r[2], s[2]) - Math.max(r[0], s[0]) > EPS && Math.min(r[3], s[3]) - Math.max(r[1], s[1]) > EPS

/**
 * The underbump size as stored in a design.
 *
 * A stored `outer` square is ignored.
 *
 * @param {object|null} raw The stored `bump_pads`.
 * @returns {{middle: number|null}} The UBM square side (mm), BUMP_PADS.middle (the IndiumBump file's, else null) when
 *   missing or not a number.
 */
export function normalizePads(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {}
  const middle = stored.middle
  const isValid = middle !== undefined && middle !== null && middle !== '' && Number.isFinite(Number(middle))
  return { middle: isValid ? Number(middle) : BUMP_PADS.middle }
}

/**
 * A design's underbump size.
 *
 * @param {object} [doc] The layout document.
 * @returns {{middle: number, outer: number}} The UBM square side (mm). `outer`, the outermost underbump shape the corner
 *   zones are measured on, is that same square.
 */
export function padsOf(doc) {
  const pads = normalizePads(doc?.bump_pads)
  return { ...pads, outer: pads.middle }
}

/**
 * A merged group's own margins.
 *
 * The margins are how far its rectangle reaches past its members' squares on each side, in x and in y. A missing or
 * zero margin means tight around the squares.
 *
 * @param {object} g The group.
 * @returns {{margin_x?: number, margin_y?: number}} Only the margins above 0 (mm).
 */
export function groupMargins(g) {
  const margins = {}
  for (const key of ['margin_x', 'margin_y']) {
    if (Number(g?.[key]) > 0) margins[key] = Number(g[key])
  }
  return margins
}

// A rectangle grown by a group's margins on every side.
const grown = (r, g) => {
  const { margin_x: marginX = 0, margin_y: marginY = 0 } = groupMargins(g)
  return [r[0] - marginX, r[1] - marginY, r[2] + marginX, r[3] + marginY]
}

/**
 * The merged underbump groups that still mean something, as the backend's tidy_groups.
 *
 * A group keeps only members that are bumps of `fixtures`, not already in an earlier group, and on the chip of its
 * first member. A group left with fewer than two members is dropped.
 *
 * @param {object[]|null} groups The stored groups.
 * @param {object[]|null} fixtures The design's fixtures.
 * @returns {{id: string, members: string[], margin_x?: number, margin_y?: number}[]} The tidy groups.
 */
export function tidyGroups(groups, fixtures) {
  const bumps = new Map((fixtures ?? []).filter((f) => f.kind === 'bump').map((f) => [f.id, f]))
  const taken = new Set()
  const tidy = []
  for (const group of groups ?? []) {
    let members = [...new Set(group.members ?? [])].filter((m) => bumps.has(m) && !taken.has(m))
    if (members.length) members = members.filter((m) => bumps.get(m).chip === bumps.get(members[0]).chip)
    if (members.length < 2) continue
    members.forEach((m) => taken.add(m))
    tidy.push({ id: group.id, members, ...groupMargins(group) })
  }
  return tidy
}

/**
 * The underbump rectangles.
 *
 * There is one per lone bump, and one per merged group around its members' squares, grown by its margins.
 *
 * @param {object[]|null} fixtures The design's fixtures.
 * @param {object[]|null} groups The stored groups.
 * @param {{middle: number, outer: number}} pads The underbump size from `padsOf`.
 * @returns {object[]} [{ owner, members, chip, middle, outer }], where `owner` is the bump or group id and `middle` and
 *   `outer` are rects [x0, y0, x1, y1] in the frame the bumps are given in.
 */
export function underbumpRects(fixtures, groups, pads) {
  if (!(pads?.middle > 0)) return [] // no UBM square set yet
  const bumps = (fixtures ?? []).filter((f) => f.kind === 'bump')
  const byId = new Map(bumps.map((b) => [b.id, b]))
  const tidy = tidyGroups(groups, bumps)
  const grouped = new Set(tidy.flatMap((g) => g.members))
  const groupUnits = tidy.map((g) => ({ owner: g.id, members: g.members, group: g }))
  const loneUnits = bumps.filter((b) => !grouped.has(b.id)).map((b) => ({ owner: b.id, members: [b.id] }))
  return [...groupUnits, ...loneUnits].map(({ group, ...unit }) => {
    const memberBumps = unit.members.map((m) => byId.get(m))
    const rect = (side) => grown(bbox(memberBumps.map((b) => squareRect(b.x, b.y, side))), group)
    return { ...unit, chip: memberBumps[0].chip, middle: rect(pads.middle), outer: rect(pads.outer) }
  })
}

/**
 * A checker for bumps against the rules.
 *
 * Bumps are kept in a bucket grid so a design with thousands of them stays fast. Each bucket is at least the gap plus
 * the largest bump wide, so a too-near neighbor is never more than one bucket away.
 *
 * @param {object[]} stack The chips, which give the corner zones.
 * @param {object[]} [bumps=[]] The bumps already there.
 * @param {object} [options]
 * @param {{middle: number, outer: number}} [options.pads] The design's underbump size.
 * @param {object[]} [options.groups=[]] The design's merged groups, which the corner zones are measured on.
 * @returns {object} The checker:
 *   `check(b, ignore)` gives null or the first problem, { kind: 'zone', chip } or { kind: 'gap', id, gap }, ignoring
 *   the bump with id `ignore`.
 *   `add(b)` counts b as present from now on.
 *   `inZones(b)` lists every corner zone b reaches into.
 *   `tooNear(b, ignore)` lists every bump too near b, as [{ id, gap }], nearest first.
 *   `zoneRect(b)` is the part of b that must keep out of the zones, or null when that is the circle itself.
 */
export function bumpChecker(stack, bumps = [], { pads = padsOf(), groups = [] } = {}) {
  const zones = cornerZones(stack)
  const byId = new Map()
  const groupOf = new Map()
  for (const group of groups ?? []) {
    for (const member of group.members ?? []) groupOf.set(member, group)
  }
  const gapShape = (b) => (BUMP_GAP_OUTLINE === 'outer' ? { ...b, shape: 'square', size: pads.outer } : b)

  // At least 1 um, so a grid of size-less bumps still has cells.
  let cell = BUMP_MIN_GAP + Math.max(1e-3, ...bumps.map((b) => Number(b.size) || 0))
  const buckets = new Map()
  const all = []
  const bucketKey = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`
  const putInBucket = (b) => {
    const key = bucketKey(b.x, b.y)
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(b)
  }
  const add = (b) => {
    all.push(b)
    if (b.id != null) byId.set(b.id, b)
    if (BUMP_MIN_GAP + b.size > cell) {
      // A larger bump: rebuild the buckets wider so neighbors stay within one bucket.
      cell = BUMP_MIN_GAP + b.size
      buckets.clear()
      all.forEach(putInBucket)
    } else {
      putInBucket(b)
    }
  }
  bumps.forEach(add)

  // Bumps on b's chip nearer to it than the gap, nearest first. b itself may be one of them.
  const tooNearByScan = (b, ignore) =>
    all
      .filter((other) => other !== b && (ignore == null || other.id !== ignore) && other.chip === b.chip)
      .map((other) => ({ id: other.id, gap: bumpGap(gapShape(b), gapShape(other)) }))
      .filter((other) => other.gap < BUMP_MIN_GAP - EPS)
      .sort((p, q) => p.gap - q.gap)

  const tooNear = (b, ignore = null) => {
    if (BUMP_MIN_GAP + b.size > cell) return tooNearByScan(b, ignore)
    const cellX = Math.floor(b.x / cell)
    const cellY = Math.floor(b.y / cell)
    const near = []
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        for (const other of buckets.get(`${cellX + i},${cellY + j}`) ?? []) {
          if (other === b || (ignore != null && other.id === ignore) || other.chip !== b.chip) continue
          const gap = bumpGap(gapShape(b), gapShape(other))
          if (gap < BUMP_MIN_GAP - EPS) near.push({ id: other.id, gap })
        }
      }
    }
    return near.sort((p, q) => p.gap - q.gap)
  }

  // The part of b that keeps out of the corner zones: its circle (null), or its outer square, or its group's outer
  // rectangle with the other members where they are and b where it is asked about.
  const zoneRect = (b) => {
    // With no UBM square yet the rule is measured on the circle.
    if (BUMP_ZONE_OUTLINE === 'circle' || !(pads.outer > 0)) return null
    const group = b.id != null ? groupOf.get(b.id) : null
    let members = [b]
    if (group) members = group.members.map((m) => (m === b.id ? b : byId.get(m))).filter(Boolean)
    return grown(bbox(members.map((m) => squareRect(m.x, m.y, pads.outer))), group)
  }

  const inZones = (b) => {
    const rect = zoneRect(b)
    return zones.filter((zone) => (rect ? rectsOverlap(rect, zone.rect) : toRect(b, zone.rect) < -EPS))
  }

  const check = (b, ignore = null) => {
    const zone = inZones(b)[0]
    if (zone) return { kind: 'zone', chip: zone.chip }
    const nearest = tooNear(b, ignore)[0]
    return nearest ? { kind: 'gap', ...nearest } : null
  }

  return { check, add, tooNear, inZones, zoneRect }
}

/**
 * A rule problem in words.
 *
 * @param {object|null} issue A problem from `bumpChecker().check`.
 * @param {function(string): string} [label] Names a chip from its id.
 * @returns {string|null} The message, or null with no problem.
 */
export function bumpIssueText(issue, label = (id) => id) {
  if (!issue) return null
  if (issue.kind === 'zone') {
    return `No bumps in the ${um(BUMP_CORNER_ZONE)} µm corner zones of a chip: it would reach into a corner of ${label(issue.chip)}.`
  }
  const where = issue.gap < 0 ? `overlap ${issue.id}` : `be ${um(issue.gap)} µm from ${issue.id}`
  return BUMP_MIN_GAP > 0 ? `Bumps keep at least ${um(BUMP_MIN_GAP)} µm apart, edge to edge: it would ${where}.` : `Bumps may not overlap: it would ${where}.`
}

/**
 * The bumps of `fixtures` that break the rules. They are reported only, never changed.
 *
 * @param {object[]} stack The chips.
 * @param {object[]} fixtures The design's fixtures.
 * @param {function(string): string} [label] Names a chip from its id.
 * @param {object} [options]
 * @param {{middle: number, outer: number}} [options.pads] The design's underbump size.
 * @param {object[]} [options.groups=[]] The design's merged groups.
 * @returns {Map<string, string>} Bump id to a short description of what is wrong.
 */
export function bumpProblems(stack, fixtures, label = (id) => id, { pads = padsOf(), groups = [] } = {}) {
  const bumps = (fixtures ?? []).filter((f) => f.kind === 'bump')
  const problems = new Map()
  if ((stack ?? []).length < 2 || !bumps.length) return problems
  const checker = bumpChecker(stack, bumps, { pads, groups: tidyGroups(groups, bumps) })
  for (const b of bumps) {
    const parts = []
    const zoneChips = [...new Set(checker.inZones(b).map((zone) => label(zone.chip)))]
    if (zoneChips.length) parts.push(`in a ${um(BUMP_CORNER_ZONE)} µm corner zone of ${zoneChips.join(', ')}`)
    const nearIds = checker.tooNear(b).map((other) => other.id)
    if (nearIds.length) parts.push(`less than ${um(BUMP_MIN_GAP)} µm from ${nearIds.join(', ')}`)
    if (parts.length) problems.set(b.id, parts.join(' and '))
  }
  return problems
}

/** The least grid pitch (mm) for bumps of `size` mm: the size plus the gap. */
export const minBumpPitch = (size) => size + BUMP_MIN_GAP
