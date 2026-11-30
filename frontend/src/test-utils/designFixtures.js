// Small synthetic design payloads, in the shape GET /api/design/current and
// POST /api/design/load return (backend/services/geometry_export.py).
//
// Polygons are encoded as [polygon][ring][point][x, y] (ring 0 = outer, the
// rest holes; rings are closed - last point == first). World units are the
// design's `units` (mm here), y up.
//
// The layout (a 1 mm x 1 mm chip, bounds [0, 0, 1, 1]):
//
//   y=1 +-------------------------------------------+
//       |                                           |
//       |   +-- Q1 pocket (cutout, id 1) --+        |
//       |   |  +-- Q1 pad (metal, id 0) +  |        |
//       |   |  |          [jj id 4]     |==+== TL trace (metal, id 2) ==> x=1
//       |   |  +------------------------+  |  inside TL cutout (id 3)
//       |   +------------------------------+        |
//       |              TL path (line only, id 6) -- |
//   y=0 +-------------------------------------------+
//
// Everything a test clicks is chosen so that at the viewer harness scale
// (1 px = 1 um) the other geometry is well outside the 8 px snap radius.

export function rect(x0, y0, x1, y1) {
  return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
}

export const PAD = { id: 0, component: 'Q1', element: 'pad', kind: 'poly', layer: 1, chip: 'main', subtract: false,
  helper: false, polygons: [rect(0.2, 0.4, 0.4, 0.6)], lines: [] }
export const POCKET = { id: 1, component: 'Q1', element: 'pocket', kind: 'poly', layer: 1, chip: 'main', subtract: true,
  helper: false, polygons: [rect(0.1, 0.3, 0.5, 0.7)], lines: [] }
export const TRACE = { id: 2, component: 'TL', element: 'trace', kind: 'path', layer: 1, chip: 'main', subtract: false,
  helper: false, polygons: [rect(0.5, 0.49, 1.0, 0.51)], lines: [] }
export const TRACE_GAP = { id: 3, component: 'TL', element: 'trace_gap', kind: 'path', layer: 1, chip: 'main',
  subtract: true, helper: false, polygons: [rect(0.5, 0.47, 1.0, 0.53)], lines: [] }
// A Qiskit Metal junction shape drawn over the pad (overlaps it).
export const JJ_SHAPE = { id: 4, component: 'Q1', element: 'rect_jj', kind: 'junction', layer: 1, chip: 'main',
  subtract: false, helper: false, polygons: [rect(0.28, 0.45, 0.32, 0.55)], lines: [] }
export const HELPER = { id: 5, component: 'Q1', element: 'marker', kind: 'poly', layer: 1, chip: 'main', subtract: false,
  helper: true, polygons: [rect(0.05, 0.05, 0.08, 0.08)], lines: [] }
// A zero-width path: no polygons, only a line.
export const LINE = { id: 6, component: 'TL', element: 'centerline', kind: 'path', layer: 1, chip: 'main', subtract: false,
  helper: false, polygons: [], lines: [[[0.6, 0.2], [0.8, 0.2]]] }

export const COMPONENTS = [
  { name: 'Q1', id: 1, class_name: 'TransmonPocket', module: 'qiskit_metal.qlibrary.qubits', shape_count: 5,
    options: { pos_x: '0.3mm', pos_y: '0.5mm', pad_width: '200um', connection_pads: { a: { pad_gap: '15um' } },
      chip: 'main', orientation: 0, hfss_wire_bonds: false, _list: [1, 2] } },
  { name: 'TL', id: 2, class_name: 'RouteStraight', module: 'qiskit_metal.qlibrary.tlines', shape_count: 3,
    options: { trace_width: '20um' } },
]

// Ground plane: chip rectangle with the two cutouts as holes.
export const GROUND = [{ chip: 'main', layer: 1,
  polygons: [[rect(0, 0, 1, 1)[0], rect(0.1, 0.3, 0.5, 0.7)[0], rect(0.5, 0.47, 1.0, 0.53)[0]]] }]

export function makeDesign(overrides = {}) {
  return {
    units: 'mm',
    bounds: [0, 0, 1, 1],
    chips: [{ name: 'main', bounds: [0, 0, 1, 1] }],
    layers: [1],
    components: COMPONENTS,
    shapes: [PAD, POCKET, TRACE, TRACE_GAP, JJ_SHAPE, HELPER, LINE],
    ground: GROUND,
    variables: {},
    jj_wires: [],
    jj_points: [],
    open_ends: [],
    ports: [],
    mesh_rules: [],
    ...overrides,
  }
}

// What /api/design/current returns around a design.
export function makeResult(design = makeDesign(), extra = {}) {
  return {
    ok: true,
    script_path: 'D:\\designs\\chip.py',
    elapsed_s: 2.5,
    loaded_at: 1000,
    log: '',
    can_undo: false,
    can_redo: false,
    region: null,
    design,
    ...extra,
  }
}

// A junction wire from the pad top up to the chip ground (drawn with the J tool).
export const WIRE = { id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0.3, 0.6], [0.3, 0.9]] }
export const POINT = { id: 'p1', name: 'JJ1', wire: 'w1', pos: [0.3, 0.75], length_um: 2 }

// A lumped port (drawn line) and a wave port on the chip's right edge.
export const LUMPED_PORT = {
  id: 'p1', name: 'Port1', kind: 'lumped', method: 'line', a: [0.7, 0.8], b: [0.7, 0.9], width_um: 10, layer: 1,
  impedance_ohm: 50, renormalize: true, deembed: true, error: null,
  polygon: [rect(0.695, 0.8, 0.705, 0.9)[0]],
  line: [[0.7, 0.8], [0.7, 0.9]],
}
export const WAVE_PORT = {
  id: 'p2', name: 'Port2', kind: 'wave', width_um: 176, height_um: 176, deembed_um: 0, impedance_ohm: 50,
  renormalize: true, deembed: true, error: null, mesh_um: 5, mesh_local: true,
  // First side of the footprint = the dotted line drawn along the chip edge.
  polygon: [[[1, 0.412], [1, 0.588], [1, 0.588], [1, 0.412], [1, 0.412]]],
  line: [[0.99, 0.51], [0.99, 0.53]],
  line_user: null,
  mesh_window: [[1, 0.46], [1, 0.54]],
}

// A fine-mesh rule on Q1's pad with its previews (services/mesh_rules.py).
export const MESH_RULE = {
  id: 'm1', name: 'mesh1', label: 'Q1', shapes: [['Q1', 'pad']], length_um: 100, length_edited: false,
  feature_um: 200, band: true, band_um: 10, band_mesh_um: null,
  band_preview: [rect(0.09, 0.29, 0.51, 0.71)],
  pieces_preview: [],
  cuts: [],
}

// --- Fine mesh in one place: virtual shapes, open ends, port rules -----------
// (backend services/virtual_shapes.py; ids start at 1_000_000.)

// The gap an open end cuts into the ground (hit-only in the viewer: Gap tool).
export const VIRTUAL_OPEN_END = { id: 1000000, component: 'open end', element: 'open1', kind: 'poly', layer: 1,
  chip: 'main', subtract: true, helper: false, virtual: 'open_end', polygons: [rect(0.6, 0.1, 0.8, 0.13)], lines: [] }
// The metal of a junction wire (hit-only in the viewer: Metal tool).
export const VIRTUAL_WIRE = { id: 1000001, component: 'jj', element: 'wire1', kind: 'poly', layer: 1,
  chip: 'main', subtract: false, helper: false, virtual: 'jj_wire', polygons: [rect(0.298, 0.7, 0.302, 0.9)], lines: [] }
// The open end that makes VIRTUAL_OPEN_END (as the Open ends table lists it).
export const OPEN_END = { id: 'o1', name: 'open1', length_um: 30, margin_um: 5, polygon: rect(0.6, 0.1, 0.8, 0.13) }

// Fine-mesh rules on a lumped port / a junction (kind 'port'; services/port_mesh.py).
export const PORT_RULE = {
  id: 'm1', name: 'mesh1', kind: 'port', object_kind: 'lumped', label: 'lumped port: Port1', shapes: [['port', 'p1']],
  length_um: 5, length_edited: false, feature_um: 10, local: true, left_um: 0, right_um: 0, above_um: 0, below_um: 0,
  window_preview: null,
}
export const JJ_RULE = {
  id: 'm2', name: 'mesh2', kind: 'port', object_kind: 'junction', label: 'junction: JJ1', shapes: [['jj', 'p1']],
  length_um: 2, length_edited: false, feature_um: 4, local: true, left_um: 0, right_um: 0, above_um: 0, below_um: 0,
  window_preview: null,
}
