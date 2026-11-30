// Rules for the connection pads of a Qiskit Metal qubit (TransmonPocket and its variants, TransmonCross and others).
//
// `connection_pads` maps a pad's name to the options that differ from the class's `_default_connection_pads`. The
// Design tab edits it with clicks and boxes. The rules live here so they can be tested without a browser.
//
// A pocket pad sits at a corner of the pocket, given by loc_W (-1 left, +1 right) and loc_H (-1 bottom, +1 top).
// TransmonPocket6 also allows 0. A cross pad sits on one arm, given by connector_location: 0 west, 90 north, 180 east,
// 270 south. Only what differs from the defaults is stored, so a pad with default sizes is {loc_W: 1, loc_H: 1}.

import { freeName, num, padLabel } from './padNames.js'

export const PAD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
export const CROSS_ARMS = [
  { angle: 90, label: 'North' },
  { angle: 180, label: 'East' },
  { angle: 270, label: 'South' },
  { angle: 0, label: 'West' },
]
const LOCATION_KEYS = ['loc_W', 'loc_H', 'connector_location', 'connector_type']

/**
 * The kind of pad a class has, from its per-pad defaults.
 *
 * @param {object|null} defaults The class's default pad options.
 * @returns {'pocket'|'cross'|'plain'} 'plain' is a pad with no location to click.
 */
export function padKind(defaults) {
  if (defaults && 'loc_W' in defaults) return 'pocket'
  if (defaults && 'connector_location' in defaults) return 'cross'
  return 'plain'
}

/**
 * Where a pad is. Options the pad does not list take the class's defaults.
 *
 * @param {object} pad The pad's stored options.
 * @param {string} kind The pad kind from `padKind`.
 * @param {object} defaults The class's default pad options.
 * @returns {number[]|number|null} [W, H] for a pocket, the arm's angle (degrees) for a cross, null otherwise.
 */
export function locationOf(pad, kind, defaults) {
  if (kind === 'pocket') return [num(pad?.loc_W ?? defaults?.loc_W, 1), num(pad?.loc_H ?? defaults?.loc_H, 1)]
  if (kind === 'cross') return num(pad?.connector_location ?? defaults?.connector_location, 0) % 360
  return null
}

const sameLocation = (a, b) => (Array.isArray(a) ? a[0] === b[0] && a[1] === b[1] : a === b)

/**
 * The pad already at a location.
 *
 * @param {object} pads The qubit's `connection_pads`.
 * @param {string} kind The pad kind.
 * @param {object} defaults The class's default pad options.
 * @param {number[]|number} loc The location, as from `locationOf`.
 * @param {string|null} [except=null] A pad name to leave out.
 * @returns {string|null} The pad's name, or null when the location is free.
 */
export function padAt(pads, kind, defaults, loc, except = null) {
  const name = Object.keys(pads).find((n) => n !== except && sameLocation(locationOf(pads[n], kind, defaults), loc))
  return name ?? null
}

/**
 * The pad moved to a location.
 *
 * @param {object} pad The pad's stored options.
 * @param {string} kind The pad kind.
 * @param {number[]|number} loc [W, H] for a pocket, the arm angle for a cross.
 * @returns {object} The new pad options. A plain pad is returned unchanged.
 */
export const setLocation = (pad, kind, loc) => {
  if (kind === 'pocket') return { ...pad, loc_W: loc[0], loc_H: loc[1] }
  if (kind === 'cross') return { ...pad, connector_location: String(loc) }
  return pad
}

/**
 * Every place a pad can be put.
 *
 * @param {string} kind The pad kind.
 * @param {boolean} [middle=false] Whether the class also allows 0, as TransmonPocket6 does.
 * @returns {Array<number[]|number>} The locations, with the class default (+1, +1) first for a pocket.
 */
export function locations(kind, middle = false) {
  if (kind === 'cross') return CROSS_ARMS.map((arm) => arm.angle)
  if (kind !== 'pocket') return []
  const axis = middle ? [1, 0, -1] : [1, -1]
  return axis.flatMap((w) => axis.map((h) => [w, h])).filter(([w, h]) => w !== 0 || h !== 0)
}

/**
 * A free name for a pad with no place to be named after, such as a plain connector.
 *
 * @param {object} pads The qubit's `connection_pads`.
 * @returns {string} The first free letter a, b, c ..., then p1, p2 ...
 */
export function nextPadName(pads) {
  const taken = new Set(Object.keys(pads))
  for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
    if (!taken.has(letter)) return letter
  }
  let n = taken.size + 1
  while (taken.has(`p${n}`)) n += 1
  return `p${n}`
}

/**
 * Adds a pad at the first place no pad has, or at the first place when all are taken.
 *
 * A qubit's pad is named after its place (TL, N ...). Once the qubit is rotated, the document renames it after the
 * place it has on the chip; see padNames.js.
 *
 * @param {object} pads The qubit's `connection_pads`.
 * @param {string} kind The pad kind.
 * @param {object} defaults The class's default pad options.
 * @param {boolean} [middle=false] Whether the class also allows 0.
 * @returns {{pads: object, name: string}} The new pads and the added pad's name.
 */
export function addPad(pads, kind, defaults, middle = false) {
  const places = locations(kind, middle)
  const loc = places.find((place) => !padAt(pads, kind, defaults, place)) ?? places[0]
  if (loc === undefined) {
    const name = nextPadName(pads)
    return { pads: { ...pads, [name]: {} }, name }
  }
  const pad = setLocation({}, kind, loc)
  const name = freeName(padLabel(kind, pad, 0), new Set(Object.keys(pads)))
  return { pads: { ...pads, [name]: pad }, name }
}

/** The pads without the one called `name`. */
export function removePad(pads, name) {
  const { [name]: _gone, ...rest } = pads
  return rest
}

/**
 * Renames a pad, keeping its place in the order.
 *
 * @param {object} pads The qubit's `connection_pads`.
 * @param {string} from The current name.
 * @param {string} to The new name.
 * @returns {{pads: object, error?: string}} The new pads, or the unchanged pads and an error message.
 */
export function renamePad(pads, from, to) {
  if (from === to) return { pads }
  if (!PAD_NAME.test(to)) return { pads, error: 'Use letters, digits and underscores, not starting with a digit.' }
  if (to in pads) return { pads, error: `${to} is already a pad.` }
  return { pads: Object.fromEntries(Object.entries(pads).map(([key, value]) => [key === from ? to : key, value])) }
}

/**
 * Sets one option of one pad from text. Empty text drops the key, so the class's default applies again.
 *
 * @param {object} pads The qubit's `connection_pads`.
 * @param {string} name The pad.
 * @param {string} key The option.
 * @param {string} text The value as typed.
 * @returns {object} The new pads.
 */
export function setPadOption(pads, name, key, text) {
  const pad = { ...pads[name] }
  if (String(text).trim() === '') delete pad[key]
  else pad[key] = text
  return { ...pads, [name]: pad }
}

/** The options of a pad that are not its place (sizes and gaps), in the class's own order. */
export const detailKeys = (defaults) => Object.keys(defaults ?? {}).filter((k) => !LOCATION_KEYS.includes(k))
