// Names for the connection pads of a Qiskit Metal qubit, from where each pad is on the chip, not in the qubit's own
// frame.
//
//   TransmonPocket and variants: the pads sit at the pocket's corners, named TL, TR, BL, BR.
//   TransmonCross: the pads are on the four arms, named N, E, S, W when the cross is square to the chip (rotation 0,
//   90, 180, 270), and TL, TR, BL, BR when it stands on a corner like an X (45, 135, 225, 315).
//
// The place on the chip is the pad's own place turned by the component's rotation, counter-clockwise like Qiskit
// Metal's `orientation`. So a pad's name changes when the qubit is rotated: the arm that is West at rotation 0 is
// South at 90. Only names that look like these (TL, N, BR_2 ...) are kept up to date. A name the user typed, such as
// "readout", stays as it is. A rename also reaches the connections that name the pin. These are pure functions, used
// by the document operations (layoutDoc.js) and the pads editor.

const KINDS = [[/^TransmonPocket/, 'pocket'], [/^TransmonCross/, 'cross']]
const COMPASS = { 0: 'E', 90: 'N', 180: 'W', 270: 'S' }
const CORNER = { 45: 'TR', 135: 'TL', 225: 'BL', 315: 'BR' }
const AUTO = /^(TL|TR|BL|BR|N|E|S|W)(_\d+)?$/

/** The pad kind of a library class, 'pocket' or 'cross', or null for other classes. */
export function kindOfComponent(component) {
  const match = KINDS.find(([pattern]) => pattern.test(String(component ?? '')))
  return match?.[1] ?? null
}

/** `v` as a number, or `fallback` when it is not a finite one. */
export const num = (v, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Where a pad points on the chip.
 *
 * @param {string} kind 'pocket' or 'cross'.
 * @param {object} pad The pad's stored options.
 * @param {number} [rotation=0] The component's rotation (degrees).
 * @returns {number} Degrees counter-clockwise from east, in [0, 360).
 */
export function chipAngle(kind, pad, rotation = 0) {
  let local
  if (kind === 'pocket') {
    // loc_W is -1 left or +1 right, loc_H -1 bottom or +1 top. An unlisted option takes the class default (+1, +1).
    local = (Math.atan2(num(pad?.loc_H, 1), num(pad?.loc_W, 1)) * 180) / Math.PI
  } else {
    // connector_location 0 is the west arm, 90 north, 180 east, 270 south.
    local = 180 - num(pad?.connector_location, 0)
  }
  return (((local + num(rotation, 0)) % 360) + 360) % 360
}

/** The name for a direction (degrees): the nearest of the eight names, 45 degrees apart. */
export function labelOfAngle(angle) {
  const snapped = (Math.round((((angle % 360) + 360) % 360) / 45) * 45) % 360
  return snapped % 90 === 0 ? COMPASS[snapped] : CORNER[snapped]
}

/** The name of a pad's place on the chip for a component turned by `rotation` degrees. */
export const padLabel = (kind, pad, rotation = 0) => labelOfAngle(chipAngle(kind, pad, rotation))

/** Whether a name is one this module gives and keeps up to date (TL, N, BR_2 ...). */
export const isAutoName = (name) => AUTO.test(String(name))

/** `base`, or the first of base_2, base_3 ... that is not in `taken`. */
export function freeName(base, taken) {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}_${n}`)) n += 1
  return `${base}_${n}`
}

/**
 * Gives every automatically named pad the name of its place on the chip.
 *
 * @param {object|null} pads The `connection_pads` dict.
 * @param {string|null} kind 'pocket' or 'cross'.
 * @param {number} [rotation=0] The component's rotation (degrees).
 * @returns {{pads: object, renames: Object<string, string>}} The pads and the renames, old name to new. `pads` is the
 *   same object when nothing changes.
 */
export function autoRename(pads, kind, rotation = 0) {
  if (!kind || !pads) return { pads, renames: {} }
  // Typed names keep theirs, so automatic names must avoid them.
  const taken = new Set(Object.keys(pads).filter((name) => !isAutoName(name)))
  const next = {}
  const renames = {}
  for (const [name, pad] of Object.entries(pads)) {
    if (!isAutoName(name)) {
      next[name] = pad
      continue
    }
    const newName = freeName(padLabel(kind, pad, rotation), taken)
    taken.add(newName)
    next[newName] = pad
    if (newName !== name) renames[name] = newName
  }
  if (!Object.keys(renames).length) return { pads, renames }
  return { pads: next, renames }
}

/**
 * Names the pads of an instance after their place on the chip, and makes the connections that name a renamed pin
 * follow.
 *
 * @param {object} doc The layout document.
 * @param {string} id The instance.
 * @returns {object} The new document, or `doc` itself when nothing is renamed.
 */
export function syncPadNames(doc, id) {
  const instance = doc.instances.find((i) => i.id === id)
  const kind = kindOfComponent(instance?.component)
  const pads = instance?.params?.connection_pads
  if (!kind || !pads || typeof pads !== 'object') return doc
  const { pads: renamed, renames } = autoRename(pads, kind, instance.rotation)
  if (!Object.keys(renames).length) return doc
  const renameEnd = (end) => (end.instance === id && renames[end.port] ? { ...end, port: renames[end.port] } : end)
  return {
    ...doc,
    instances: doc.instances.map((i) => (i.id === id ? { ...i, params: { ...i.params, connection_pads: renamed } } : i)),
    connections: (doc.connections ?? []).map((c) => ({ ...c, a: renameEnd(c.a), b: renameEnd(c.b) })),
  }
}
