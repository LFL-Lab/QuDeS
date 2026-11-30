// Drag handles for the parameters of a placed component.
//
// For each numeric parameter the backend measures which edge of the component moves, and how far per unit of the
// parameter (services/layout/sensitivity.py). Dragging that edge by some distance therefore changes the parameter by
// distance / displacement. Everything here is pure arithmetic on that measurement.

// Two handles whose directions of travel have a cosine below this face roughly opposite ways.
const OPPOSITE_COS = -0.5

const hasIndex = (handle) => handle.index !== null && handle.index !== undefined

const withUnit = (handle, number) => (handle.unit ? `${number}${handle.unit}` : number)

/**
 * The handles of a sensitivity answer as a flat list for the canvas, one per edge or corner a parameter moves.
 *
 * A parameter that resizes the metal also moves the gap cut around it. That second handle would sit beside the first
 * and be mistaken for another parameter, so only the metal edge is offered. A parameter that moves only the gap keeps
 * its own handle.
 *
 * @param {object} data The backend's sensitivity answer, with `params`.
 * @returns {object[]} The handles, each with the parameter's fields and its own (key, param, index, value, unit, step,
 *   dimension, path, label, and the handle's x, y, vx, vy, subtract...). `path` is where a value nested inside an
 *   option lives, e.g. ['connection_pads', 'a', 'claw_length'].
 */
export function flattenHandles(data) {
  const handles = []
  for (const param of data?.params ?? []) {
    const movesMetal = param.handles.some((h) => !h.subtract)
    param.handles.forEach((handle, i) => {
      if (movesMetal && handle.subtract) return
      handles.push({
        key: `${param.name}[${param.index ?? ''}]#${i}`,
        param: param.name,
        index: param.index,
        value: param.value,
        unit: param.unit,
        step: param.step,
        dimension: param.dimension,
        path: param.path,
        label: param.label,
        ...handle,
      })
    })
  }
  return handles
}

/**
 * How far to change the parameter for a drag: the drag's component along the handle's direction of travel.
 *
 * @param {{vx: number, vy: number}} handle The handle's travel (mm per unit of the parameter).
 * @param {number} dx Drag in x (mm).
 * @param {number} dy Drag in y (mm).
 * @returns {number} The change in the parameter, 0 for a handle that does not move.
 */
export function deltaForDrag(handle, dx, dy) {
  const lengthSquared = handle.vx * handle.vx + handle.vy * handle.vy
  return lengthSquared === 0 ? 0 : (dx * handle.vx + dy * handle.vy) / lengthSquared
}

/**
 * The parameter's new number after a drag, rounded to what a person would type.
 *
 * A positive value (a length) never goes negative. Values of 100 or more keep one decimal, 10 or more two, smaller
 * ones three.
 *
 * @param {{value: number}} handle The handle.
 * @param {number} delta The change from `deltaForDrag`.
 * @returns {number} The new value.
 */
export function newNumber(handle, delta) {
  let value = handle.value + delta
  if (handle.value > 0 && value < 0) value = 0
  let digits = 3
  if (Math.abs(value) >= 100) digits = 1
  else if (Math.abs(value) >= 10) digits = 2
  return Math.round(value * 10 ** digits) / 10 ** digits
}

/**
 * The parameter's value to store in the design.
 *
 * @param {object} handle The handle.
 * @param {number} number The new number.
 * @param {number[]|null} [currentPair=null] The current pair, for a handle of one element of a pair.
 * @returns {number|string|number[]} The pair with the element replaced, text with its unit for Metal, or a plain number.
 */
export function paramValue(handle, number, currentPair = null) {
  if (hasIndex(handle)) {
    const pair = Array.isArray(currentPair) ? [...currentPair] : [0, 0]
    pair[handle.index] = number
    return pair
  }
  return withUnit(handle, number)
}

/** The label shown while dragging, e.g. "pad_height 95 um". */
export function handleLabel(handle, number) {
  let name = handle.label
  if (name === null || name === undefined) name = hasIndex(handle) ? `${handle.param}[${handle.index}]` : handle.param
  const unit = handle.unit ? ` ${handle.unit}` : ''
  return `${name} ${number}${unit}`
}

/** Where the handle is after the drag, for feedback before the layout is rebuilt: { x, y } (mm). */
export function displaced(handle, delta) {
  return { x: handle.x + handle.vx * delta, y: handle.y + handle.vy * delta }
}

/**
 * The number typed into a handle's box, such as "120", "120.5" or "120 um".
 *
 * @param {{value: number}} handle The handle.
 * @param {string} text The typed text.
 * @returns {number|null} The number, or null when it is not usable. A value that is not negative now (a length)
 *   cannot be made negative.
 */
export function parseTyped(handle, text) {
  const trimmed = String(text).trim().replace(/\s*(um|µm|μm)$/i, '')
  if (trimmed === '' || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || (handle.value >= 0 && value < 0)) return null
  return value
}

/**
 * The dimension a parameter stands for, as lines to draw, one per handle group (pair element).
 *
 * When the handles carry the backend's measured `dimension` ({ a, b, va, vb }), the line runs between those two
 * outline points, each end following its own movement while the parameter is dragged; a null dimension means there
 * is no such pair. Otherwise, when two handles move opposite edges, the line spans between them. Failing that, it runs
 * from the handle back along its direction of travel by the parameter's length: the edge moves |v| mm per unit, so
 * value x |v| is how far it sits from where it starts.
 *
 * @param {object[]} handles All handles, from `flattenHandles`.
 * @param {object|null} active The handle being dragged or hovered.
 * @param {function(object): number[]} [at] A handle's current position (mm).
 * @param {function(object): number} [number] A handle's current value.
 * @returns {{key: string, a: number[], b: number[], text: string}[]} The lines.
 */
export function dimensionLines(handles, active, at = (h) => [h.x, h.y], number = (h) => h.value) {
  if (!active) return []
  const ofActive = handles.filter((h) => h.param === active.param && (!hasIndex(active) || h.index === active.index))
  const groups = new Map()
  for (const handle of ofActive) groups.set(handle.index ?? '', [...(groups.get(handle.index ?? '') ?? []), handle])
  const lines = []
  for (const [groupIndex, group] of groups) {
    const key = `${active.param}[${groupIndex}]`
    if (group[0].dimension !== undefined) {
      const line = measuredLine(group[0], number)
      if (line) lines.push({ key, ...line })
      continue
    }
    const opposite = mostOppositePair(group)
    if (opposite) {
      lines.push({ key, a: at(opposite.a), b: at(opposite.b), text: handleLabel(opposite.a, number(opposite.a)) })
      continue
    }
    // Use the metal edge, not the gap cut around it, which sits farther out: the pad is what the parameter sizes.
    const handle = group.find((h) => !h.subtract) ?? group[0]
    const length = Math.hypot(handle.vx, handle.vy)
    if (!length) continue
    const [x, y] = at(handle)
    const value = number(handle)
    lines.push({
      key,
      a: [x - (handle.vx / length) * value * length, y - (handle.vy / length) * value * length],
      b: [x, y],
      text: handleLabel(handle, value),
    })
  }
  return lines
}

/** The backend-measured dimension line of a handle, moved by the current drag, or null when there is none. */
function measuredLine(handle, number) {
  const dim = handle.dimension
  if (!dim) return null
  const value = number(handle)
  const change = value - handle.value
  return {
    a: [dim.a[0] + dim.va[0] * change, dim.a[1] + dim.va[1] * change],
    b: [dim.b[0] + dim.vb[0] * change, dim.b[1] + dim.vb[1] * change],
    text: handleLabel(handle, value),
  }
}

/** The two handles of a group whose directions of travel are most nearly opposite, or null when none face apart. */
function mostOppositePair(group) {
  let best = null
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      const [a, b] = [group[i], group[j]]
      const cos = (a.vx * b.vx + a.vy * b.vy) / ((Math.hypot(a.vx, a.vy) * Math.hypot(b.vx, b.vy)) || 1)
      if (cos < OPPOSITE_COS && (!best || cos < best.cos)) best = { cos, a, b }
    }
  }
  return best
}

/**
 * A copy of `value` with the entry at `keys` replaced. This is how a number nested inside an option is changed.
 *
 * @param {*} value The option value.
 * @param {string[]} keys The path inside it.
 * @param {*} leaf The new entry.
 * @returns {*} The new value.
 */
export function setIn(value, keys, leaf) {
  if (!keys.length) return leaf
  const base = value && typeof value === 'object' ? value : {}
  return { ...base, [keys[0]]: setIn(base[keys[0]], keys.slice(1), leaf) }
}

/**
 * The option a handle belongs to and what to store in it.
 *
 * @param {object} handle The handle.
 * @param {number} number The new number.
 * @param {*} current The option's current value.
 * @returns {{name: string, value: *}} E.g. 'connection_pads' and the updated dict for a claw length.
 */
export function storeValue(handle, number, current) {
  if (!handle.path) return { name: handle.param, value: paramValue(handle, number, current) }
  const [top, ...rest] = handle.path
  return { name: top, value: setIn(current, rest, withUnit(handle, number)) }
}
