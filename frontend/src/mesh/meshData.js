/**
 * The mesh viewer's data helpers, with no rendering.
 *
 * They decode what /api/mesh/* sends, build the tree of mesh groups the viewer lists, pick which groups a preset
 * shows, and choose the colors.
 */

/** The bytes of a base64 string. */
function decodeBytes(b64) {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Decodes base64 into 32-bit floats.
 *
 * @param {string} b64
 * @returns {Float32Array}
 */
export function decodeF32(b64) {
  return new Float32Array(decodeBytes(b64).buffer)
}

/**
 * Decodes base64 into 32-bit unsigned integers.
 *
 * @param {string} b64
 * @returns {Uint32Array}
 */
export function decodeU32(b64) {
  return new Uint32Array(decodeBytes(b64).buffer)
}

/** Group kinds in the order the list shows them, with their headings. */
export const KINDS = [
  { kind: 'volume', title: 'Volumes' },
  { kind: 'conductor', title: 'Conductors' },
  { kind: 'gap', title: 'Gap refinement' },
  { kind: 'port', title: 'Ports and junctions' },
  { kind: 'interface', title: 'Interfaces' },
  { kind: 'other', title: 'Other' },
]

/**
 * Builds the tree of mesh groups the viewer lists.
 *
 * A refinement piece (kind 'refine') hangs under its conductor (`parent`). A piece whose parent is missing is listed
 * with the conductors. Kinds without groups are left out.
 *
 * @param {object[]} groups The groups as /mesh/info lists them: { name, dim, count, kind, parent, label }.
 * @returns {Array<{kind: string, title: string, items: object[]}>} Each item is a group plus `pieces`, the refinement
 *   pieces of that conductor.
 */
export function groupTree(groups) {
  const pieces = new Map()
  const top = []
  for (const group of groups) {
    if (group.kind === 'refine' && groups.some((other) => other.name === group.parent)) {
      pieces.set(group.parent, [...(pieces.get(group.parent) ?? []), group])
    } else if (group.kind === 'refine') {
      top.push({ ...group, kind: 'conductor' })
    } else {
      top.push(group)
    }
  }
  return KINDS.map(({ kind, title }) => ({
    kind,
    title,
    items: top
      .filter((group) => group.kind === kind)
      .map((group) => ({ ...group, pieces: pieces.get(group.name) ?? [] })),
  })).filter((section) => section.items.length)
}

/**
 * Returns every group name a tree item stands for: its own and its pieces'.
 *
 * @param {object} item A tree item from groupTree.
 * @returns {string[]}
 */
export function namesOf(item) {
  return [item.name, ...(item.pieces ?? []).map((piece) => piece.name)]
}

/** The standard views of the view buttons: the direction from the target to the camera, and which way is up. */
export const VIEWS = {
  iso: { label: 'Iso', dir: [0.55, -0.95, 0.65], up: [0, 0, 1] },
  top: { label: 'Top', dir: [0, 0, 1], up: [0, 1, 0] },
  front: { label: 'Front', dir: [0, -1, 0], up: [0, 0, 1] },
  side: { label: 'Side', dir: [1, 0, 0], up: [0, 0, 1] },
}

/** The group presets of the viewer. presetNames says which groups each shows. */
export const PRESETS = [
  { id: 'everything', label: 'Everything' },
  { id: 'metal', label: 'Metal only' },
  { id: 'metal-layer', label: 'Metal layer (top view)', view: 'top' },
  { id: 'no-volumes', label: 'All except substrate and vacuum' },
]

/**
 * Returns the names of the groups a preset shows.
 *
 * - 'everything': all but the interfaces, which are the skin of the volumes.
 * - 'metal': the conductors and their refinement pieces.
 * - 'metal-layer': the metal layer as it is meshed, which is the conductors, their pieces, the gaps between them and
 *   the ports. It is shown from the top.
 * - 'no-volumes': everything except the substrate, the vacuum box and their interfaces.
 *
 * @param {object[]} groups The mesh groups.
 * @param {string} preset A PRESETS id.
 * @returns {string[]}
 */
export function presetNames(groups, preset) {
  const pick = (test) => groups.filter(test).map((group) => group.name)
  if (preset === 'metal') return pick((g) => g.kind === 'conductor' || g.kind === 'refine')
  if (preset === 'metal-layer') return pick((g) => g.kind === 'conductor' || g.kind === 'refine' || g.kind === 'gap' || g.kind === 'port')
  if (preset === 'no-volumes') return pick((g) => g.kind !== 'volume' && g.kind !== 'interface')
  return pick((g) => g.kind !== 'interface')
}

/**
 * Returns the groups shown when the mesh is opened: the volumes drawn faint, the metal and the gaps. The interfaces are left out.
 *
 * @param {object[]} groups The mesh groups.
 * @returns {string[]}
 */
export function defaultVisible(groups) {
  return presetNames(groups, 'everything')
}

const PALETTE = ['#e4572e', '#17bebb', '#9b5de5', '#f15bb5', '#00bbf9', '#8ac926', '#ff924c', '#4361ee']
const GROUND = 'conductor_ground'
const GROUND_COLOR = '#d4a017'
// How much lighter a refinement piece is than its conductor (0 to 1).
const PIECE_LIGHTEN = 0.35

/**
 * The nets that get palette colors. A net is a conductor group, or, when fine-mesh rules cover it all over, only the
 * parent its pieces name. The ground has its own color.
 */
function netsOf(groups) {
  const names = groups.flatMap((group) => {
    if (group.kind === 'conductor') return [group.name]
    if (group.kind === 'refine' && group.parent) return [group.parent]
    return []
  })
  return [...new Set(names)].filter((name) => name !== GROUND)
}

/**
 * Returns the color of a group.
 *
 * Volumes and interfaces have fixed colors, the ground is gold, every other net has its own color, and a refinement
 * piece has its conductor's color, lighter.
 *
 * @param {object} group The group.
 * @param {object[]} groups Every group of the mesh, to number the nets.
 * @returns {string} A #rrggbb color.
 */
export function colorOf(group, groups) {
  const nets = netsOf(groups)
  const netColor = (name) => (name === GROUND ? GROUND_COLOR : PALETTE[nets.indexOf(name) % PALETTE.length])
  if (group.kind === 'volume') return group.name === 'substrate' ? '#5b7fa6' : '#9aa6b2'
  // A refinement piece listed among the conductors (its conductor is missing) keeps its piece color.
  if (group.kind === 'conductor' && !group.parent) return netColor(group.name)
  if (group.kind === 'refine' || group.kind === 'conductor') return lighten(netColor(group.parent), PIECE_LIGHTEN)
  if (group.kind === 'gap') return '#2fb59b'
  if (group.kind === 'port') return group.name.startsWith('junction_') ? '#c05bd6' : '#e0533d'
  if (group.kind === 'interface') return '#8d8d8d'
  return '#b0b0b0'
}

/**
 * Mixes a color with white.
 *
 * @param {string} hex A #rrggbb color.
 * @param {number} amount How much white, from 0 (none) to 1 (white).
 * @returns {string} A #rrggbb color.
 */
export function lighten(hex, amount) {
  const value = parseInt(hex.slice(1), 16)
  const mix = (channel) => Math.round(channel + (255 - channel) * amount)
  const red = mix((value >> 16) & 255)
  const green = mix((value >> 8) & 255)
  const blue = mix(value & 255)
  return '#' + [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('')
}

/**
 * Returns the opacity of a group's solid faces. The volumes are see-through so the metal inside shows.
 *
 * @param {object} group The group.
 * @returns {number}
 */
export function opacityOf(group) {
  if (group.kind === 'volume') return group.name === 'substrate' ? 0.35 : 0.12
  if (group.kind === 'interface') return 0.15
  return 1
}

/**
 * Returns the box around the loaded layers whose names are in `names`.
 *
 * @param {Array<{name: string, positions: ArrayLike<number>}>} layers The loaded layers, with xyz positions.
 * @param {Set<string>} names The layers to include.
 * @returns {number[][]|null} [[x0, y0, z0], [x1, y1, z1]], or null when none of them is loaded.
 */
export function boundsOfLayers(layers, names) {
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (const layer of layers) {
    if (!names.has(layer.name)) continue
    for (let i = 0; i < layer.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = layer.positions[i + k]
        if (v < low[k]) low[k] = v
        if (v > high[k]) high[k] = v
      }
    }
  }
  return Number.isFinite(low[0]) ? [low, high] : null
}

export const AXES = ['x', 'y', 'z']

/**
 * Returns the range of the section position along an axis.
 *
 * @param {number[][]} bounds The mesh bounds [[x0, y0, z0], [x1, y1, z1]].
 * @param {string} axis 'x', 'y' or 'z'.
 * @returns {number[]} [min, max].
 */
export function axisRange(bounds, axis) {
  const index = AXES.indexOf(axis)
  return [bounds[0][index], bounds[1][index]]
}

/**
 * Returns a readable slider step for the section position: about 1/500 of the range, rounded to one digit.
 *
 * @param {number[][]} bounds The mesh bounds.
 * @param {string} axis 'x', 'y' or 'z'.
 * @returns {number}
 */
export function axisStep(bounds, axis) {
  const [low, high] = axisRange(bounds, axis)
  const raw = Math.max((high - low) / 500, 1e-6)
  const decade = 10 ** Math.floor(Math.log10(raw))
  return Math.round(raw / decade) * decade
}
