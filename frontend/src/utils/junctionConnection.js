// The Design tab's junction connection (Qiskit Metal; backend layout/engine_metal._junction). It is a junction class of
// the design tool drawn between two pins that face each other across a gap, with a lead from each pin to it and, if the
// user picks one, a cut-out of their own at each pin. Its params:
//   junction_class  the class's name (a library entry with junction: true)        junction  that class's options set
//   leads           'straight' (default) | 'drawn' (paths drawn by hand) | 'none'    lead_width  e.g. '2um', no default
//   offset          along the gap from its middle, towards the second pin ('1um')  turn      0 | 90 | 180 | 270 (degrees)
//   cutout_class    a custom component (empty: none)                                cutout    its options set
//   paths, spots    leads 'drawn': the paths ([[x, y], ...]) and where the junctions go ({ x, y, angle }), in um in the
//                   frame the build reports (origin at the middle of the gap, x from the first pin to the second)

/** The lead modes as [value, label] pairs for the Leads choice. */
export const LEAD_MODES = [
  ['straight', 'straight, pin to junction'],
  ['drawn', 'drawn by hand'],
  ['none', 'none (the junction spans the gap)'],
]

/** The turns a junction can take, in degrees. */
export const TURNS = [0, 90, 180, 270]

/**
 * The library's junction classes: the tool's own and the user's QUDES_JUNCTION components.
 *
 * @param {object[] | undefined} entries The library entries.
 * @returns {object[]}
 */
export const junctionClassesOf = (entries) => (entries ?? []).filter((e) => e.junction)

/**
 * What can be a cut-out: the user's own components, not the app's internal parts. Those that say QUDES_CUTOUT come
 * first.
 *
 * @param {object[] | undefined} entries The library entries.
 * @returns {object[]}
 */
export function cutoutClassesOf(entries) {
  const own = (entries ?? []).filter((e) => e.category === 'Custom' && !e.internal && !e.junction)
  return own.sort((a, b) => Number(Boolean(b.cutout)) - Number(Boolean(a.cutout)))
}

/**
 * A copy of `obj` with `key` set to `value`, or with `key` taken out when `value` is null, undefined or ''.
 *
 * @param {object | null | undefined} obj The object to copy.
 * @param {string} key The key to set.
 * @param {*} value Its new value.
 * @returns {object | null} The copy, or null when nothing is left in it.
 */
export function withNested(obj, key, value) {
  const out = { ...(obj ?? {}) }
  if (value === null || value === undefined || value === '') delete out[key]
  else out[key] = value
  return Object.keys(out).length ? out : null
}

/**
 * What each junction connection draws: its junctions and its cut-outs, so a click on one opens the connection.
 * Before a build, a connection's only part is its first junction's name, `<id>_jj`.
 *
 * @param {object[]} connections The junction connections.
 * @param {object[] | undefined} states The build's state of each connection ({ id, junctions, cutouts }).
 * @returns {Map<string, string>} Drawn component name to connection id.
 */
export function junctionParts(connections, states) {
  const parts = new Map()
  for (const connection of connections) {
    const state = (states ?? []).find((s) => s.id === connection.id)
    const junctions = state?.junctions ?? [`${connection.id}_jj`]
    for (const name of [...junctions, ...(state?.cutouts ?? [])]) parts.set(name, connection.id)
  }
  return parts
}
