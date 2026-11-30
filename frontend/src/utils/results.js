// Pure helpers for the Results page: S-parameter transforms, plot ticks and number formatting, mesh edges and 3D
// projection.

export const SPARAM_KINDS = [
  { value: 'db', label: 'dB', unit: 'dB', axis: 'Magnitude (dB)' }, // axis: the y-axis title, where label (unit) would repeat itself
  { value: 'mag', label: 'Magnitude', unit: '' },
  { value: 'phase', label: 'Phase', unit: '°' },
  { value: 'real', label: 'Real', unit: '' },
  { value: 'imag', label: 'Imaginary', unit: '' },
]

// Ticks are written to this many significant digits.
const TICK_DIGITS = 12
// The most ticks drawn on one axis.
const MAX_TICKS = 1000

/**
 * One value of a complex S-parameter sample.
 *
 * @param {number|null} re The real part.
 * @param {number|null} im The imaginary part.
 * @param {string} kind 'real', 'imag', 'mag', 'phase' (degrees), or anything else for dB.
 * @returns {number|null} The value, or null when a part is missing or the magnitude is 0 in dB.
 */
export function sparamValue(re, im, kind) {
  if (re === null || re === undefined || im === null || im === undefined) return null
  switch (kind) {
    case 'real':
      return re
    case 'imag':
      return im
    case 'mag':
      return Math.hypot(re, im)
    case 'phase':
      return (Math.atan2(im, re) * 180) / Math.PI
    default: {
      const magnitude = Math.hypot(re, im)
      return magnitude > 0 ? 20 * Math.log10(magnitude) : null
    }
  }
}

/**
 * The two ports of an S-parameter name.
 *
 * @param {string} name E.g. "S(a,b)", or with terminal names like "S(a:1,b:1)".
 * @returns {string[]|null} [a, b], or null when it is not an S expression.
 */
export function sparamPorts(name) {
  const match = /^[A-Za-z]*\((.*),(.*)\)$/.exec(name)
  return match ? [match[1].trim(), match[2].trim()] : null
}

/** Whether an S-parameter name is a reflection, with the same port on both sides. */
export function isReflection(name) {
  const ports = sparamPorts(name)
  return Boolean(ports) && ports[0] === ports[1]
}

/** The span below which two values differ only by rounding, at the 12 significant digits ticks are written with. */
export function flatTolerance(a, b) {
  return Math.max(Math.abs(a), Math.abs(b)) * 1e-12
}

/**
 * Round tick positions covering a range.
 *
 * @param {number} min The range start.
 * @param {number} max The range end.
 * @param {number} [count=6] About how many ticks.
 * @returns {number[]} Ticks at 1, 2, 5 or 10 times a power of ten. Empty for a non-finite range or one that would need
 *   more than MAX_TICKS ticks.
 */
export function niceTicks(min, max, count = 6) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return []
  if (min === max) return [min]
  // A range at the floating-point resolution of its values (two curves equal up to rounding) is one value. Its step
  // would need tick numbers beyond 2^53, where k++ stops counting and the loop below would never end.
  if (max - min <= flatTolerance(min, max)) return [Number(((min + max) / 2).toPrecision(TICK_DIGITS))]
  const raw = (max - min) / Math.max(1, count)
  const pow = 10 ** Math.floor(Math.log10(raw))
  const fraction = raw / pow
  let multiple = 10
  if (fraction <= 1) multiple = 1
  else if (fraction <= 2) multiple = 2
  else if (fraction <= 5) multiple = 5
  const step = multiple * pow
  const first = Math.ceil(min / step - 1e-9)
  const last = Math.floor(max / step + 1e-9)
  if (!(last - first <= MAX_TICKS)) return []
  const ticks = []
  for (let k = first; k <= last; k++) ticks.push(Number((k * step).toPrecision(TICK_DIGITS)))
  return ticks
}

/** Decade ticks for a log axis over [min, max], both above 0. */
export function logTicks(min, max) {
  const ticks = []
  for (let exponent = Math.floor(Math.log10(min)); exponent <= Math.ceil(Math.log10(max)); exponent++) {
    const value = 10 ** exponent
    if (value >= min * 0.999 && value <= max * 1.001) ticks.push(value)
  }
  return ticks
}

/**
 * A number for display.
 *
 * @param {*} v The value.
 * @param {number} [digits=4] Significant digits.
 * @returns {string} '—' when missing or NaN, exponential below 1e-3 or from 1e6 on, the text of a non-number as it is.
 */
export function fmt(v, digits = 4) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—'
  if (typeof v !== 'number') return String(v)
  const magnitude = Math.abs(v)
  if (magnitude !== 0 && (magnitude < 1e-3 || magnitude >= 1e6)) return v.toExponential(3)
  return Number(v.toPrecision(digits)).toString()
}

/**
 * A cell of an exported results table.
 *
 * A whole number (a count such as tetrahedra or a matrix size) is written in full, any other number to 6 significant
 * digits, and anything else as it is, '—' when missing.
 */
export const cellText = (v) => {
  if (typeof v !== 'number') return v ?? '—'
  return Number.isInteger(v) ? String(v) : fmt(v, 6)
}

/**
 * The unique edges of an indexed triangle list.
 *
 * @param {ArrayLike<number>} triangles Vertex indices, three per triangle. A trailing partial triangle is ignored.
 * @returns {Uint32Array} Vertex-index pairs, lower index first.
 */
export function meshEdges(triangles) {
  // The higher index of each edge seen, per lower index; no packed key, so any 32-bit index is exact.
  const seen = new Map()
  const edges = []
  const usable = triangles.length - (triangles.length % 3)
  for (let i = 0; i < usable; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = triangles[i + k]
      const b = triangles[i + ((k + 1) % 3)]
      const lo = a < b ? a : b
      const hi = a < b ? b : a
      let his = seen.get(lo)
      if (!his) seen.set(lo, (his = new Set()))
      if (!his.has(hi)) {
        his.add(hi)
        edges.push(lo, hi)
      }
    }
  }
  return Uint32Array.from(edges)
}

/**
 * The bounding box around several boxes.
 *
 * @param {Array<number[]|null>} boxes Boxes [xmin, ymin, zmin, xmax, ymax, zmax]. Empty entries are skipped.
 * @returns {number[]|null} The box, or null when there is none.
 */
export function unionBox(boxes) {
  const valid = boxes.filter(Boolean)
  if (!valid.length) return null
  return [
    Math.min(...valid.map((b) => b[0])),
    Math.min(...valid.map((b) => b[1])),
    Math.min(...valid.map((b) => b[2])),
    Math.max(...valid.map((b) => b[3])),
    Math.max(...valid.map((b) => b[4])),
    Math.max(...valid.map((b) => b[5])),
  ]
}

// Camera angles (radians) of the 3D view's preset buttons.
export const VIEW_PRESETS = {
  top: { yaw: 0, pitch: Math.PI / 2 },
  iso: { yaw: -Math.PI / 4, pitch: Math.PI / 4 },
  front: { yaw: 0, pitch: 0 },
  side: { yaw: Math.PI / 2, pitch: 0 },
}

/**
 * The orthographic projection of a model point, after centring on `center` and stretching z.
 *
 * World z is up. Yaw turns about z, and pitch tilts the view down (pi / 2 looks straight down).
 *
 * @param {number} x Model x.
 * @param {number} y Model y.
 * @param {number} z Model z.
 * @param {{yaw: number, pitch: number, center: number[], zScale: number}} view The camera.
 * @returns {number[]} [screenX, screenY, depth], with +screenY up and a larger depth nearer the viewer.
 */
export function project(x, y, z, view) {
  const { yaw, pitch, center, zScale } = view
  const px = x - center[0]
  const py = y - center[1]
  const pz = (z - center[2]) * zScale
  const cosYaw = Math.cos(yaw)
  const sinYaw = Math.sin(yaw)
  const rx = px * cosYaw - py * sinYaw
  const ry = px * sinYaw + py * cosYaw
  const cosPitch = Math.cos(pitch)
  const sinPitch = Math.sin(pitch)
  return [rx, pz * cosPitch + ry * sinPitch, pz * sinPitch - ry * cosPitch]
}

// Distinct colors for objects without one of their own.
export const PALETTE = ['#2f6fed', '#d64545', '#2f9e57', '#e0a31c', '#8a5cf5', '#14a3b8', '#d9628b', '#7a8594']

/**
 * An object's display color.
 *
 * @param {{color?: number[]}} obj The object. Its own color is an [r, g, b] triple.
 * @param {number} index The object's position, for a palette color.
 * @returns {string} A CSS color.
 */
export function objectColor(obj, index) {
  const color = obj.color
  if (Array.isArray(color) && color.length === 3 && color.every((v) => Number.isFinite(v))) {
    return `rgb(${color[0]}, ${color[1]}, ${color[2]})`
  }
  return PALETTE[index % PALETTE.length]
}

// [r, g, b] (0-255) from '#rrggbb', 'rgb(...)' or 'rgba(...)', or null.
function rgbOf(color) {
  const text = String(color).trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(text)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16))
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(text)
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null
}

// Lightness ranges (0-1) that read well on the mesh view's dark and light backgrounds.
const DARK_BACKGROUND_LIGHTNESS = [0.62, 0.85]
const LIGHT_BACKGROUND_LIGHTNESS = [0.22, 0.42]

/**
 * An object's color made readable on the mesh view's background.
 *
 * Hue and saturation are kept. Lightness is held to 62-85 % on a dark background and 22-42 % on a light one, because
 * AEDT's white port sheets would vanish on the light view and its dark substrate teal on the dark one.
 *
 * @param {string} color A CSS color.
 * @param {boolean} dark Whether the background is dark.
 * @returns {string} An hsl() color, or `color` as it is when it cannot be read.
 */
export function readableOn(color, dark) {
  const rgb = rgbOf(color)
  if (!rgb) return color
  const [r, g, b] = rgb.map((v) => Math.min(255, Math.max(0, v)) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const lightness = (max + min) / 2
  const chroma = max - min
  const saturation = chroma === 0 ? 0 : chroma / (1 - Math.abs(2 * lightness - 1))
  let sector = 0
  if (chroma) {
    if (max === r) sector = ((g - b) / chroma) % 6
    else if (max === g) sector = (b - r) / chroma + 2
    else sector = (r - g) / chroma + 4
  }
  const hue = Math.round(((sector * 60) + 360) % 360)
  const [low, high] = dark ? DARK_BACKGROUND_LIGHTNESS : LIGHT_BACKGROUND_LIGHTNESS
  const shownLightness = Math.min(high, Math.max(low, lightness))
  return `hsl(${hue}, ${Math.round(saturation * 100)}%, ${Math.round(shownLightness * 100)}%)`
}

// Materials that count as conductors.
const METAL_MATERIAL = /pec|perfect|copper|alumin|niob|tantal|gold|silver|indium|nbtin|titanium|metal/i

/**
 * What an exported AEDT object is, from what the export knows of it (name, material, sheet or solid).
 *
 * @param {object} obj The exported object.
 * @returns {'vacuum'|'port'|'metal'|'volume'} 'vacuum' for air or vacuum, 'port' for a port sheet, 'metal' for any
 *   other sheet (the app draws metal as sheets) or a conductor material, and 'volume' for the substrate and other
 *   solids.
 */
export function objectKind(obj) {
  const material = String(obj.material || '').toLowerCase()
  if (material === 'vacuum' || material === 'air') return 'vacuum'
  if (obj.sheet && /port/i.test(obj.name)) return 'port'
  if (obj.sheet || METAL_MATERIAL.test(material)) return 'metal'
  return 'volume'
}

// The quick picks of the Results mesh view, as on the Mesh page, whose "Everything" is the view's All button.
export const MESH_PICKS = [
  { id: 'metal', label: 'Metal only', kinds: ['metal'] },
  { id: 'metal-layer', label: 'Metal layer (top view)', kinds: ['metal', 'port'], view: 'top' },
  { id: 'no-volumes', label: 'All except substrate and vacuum', kinds: ['metal', 'port'] },
]

/** A profile node's properties that have a value, as [name, value] pairs. */
export function nodeProps(node) {
  return Object.entries(node.props || {}).filter(([, v]) => v !== null && v !== undefined && v !== '')
}
