import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import SchematicCanvas from './SchematicCanvas.jsx'
import SchematicSymbol from './SchematicSymbols.jsx'
import { Properties } from './SchematicChrome.jsx'
import { placeLabels } from '../utils/schematicLabels.js'
import { QUBIT_BLOCKS, localBounds, terminalLayout } from '../utils/schematicSymbols.js'
import { addComponent, addNode, addWire, wiresThrough } from '../utils/schematicDoc.js'
import * as skrf from '../utils/skrfDoc.js'
import * as jc from '../utils/jcDoc.js'
import * as scq from '../utils/scqDoc.js'

// Characterization of the Schematic tab's drawing: the exact markup of every symbol (turned, mirrored, with the
// parameters that change it), of a sheet with parts, wires, labels, a selection, a failing part and a part being placed,
// and of the properties panel; plus the geometry and document helpers the sheet is drawn from. The snapshots pin what
// is drawn, so any change to the markup shows up here.

const TYPES = [
  'resistor', 'capacitor', 'inductor', 'capacitor_q', 'inductor_q', 'series_z', 'shunt_y', 'jj', 'jj2', 'jjn', 'jjs', 'coupling',
  'squid', 'thru', 'attenuator', 'isolator', 'impedance_mismatch', 'lossless_mismatch', 'tline', 'cpw', 'mline', 'coax', 'rect_wg',
  'circ_wg', 'freespace', 'distributed', 'defined_line', 'port', 'ground', 'node', 'open', 'short', 'match', 'load', 'delay_open',
  'delay_short', 'delay_load', 'touchstone', 'tee', 'splitter', 'hybrid', 'quad_hybrid', 'hybrid180', 'coupler', 'dual_coupler',
  'mutual', 'ml', 'circuit', ...QUBIT_BLOCKS, 'warp_drive',
]
const VARIANTS = [
  { rotation: 0, mirror: false, params: {} },
  { rotation: 90, mirror: true, params: { num: '3', order: '5', source: '2', nports: '5', n: '6' } },
  { rotation: 270, mirror: false, params: { num: ' ', order: ' ', nports: '1', n: '2' } },
]

function markup(comp) {
  const { container } = render(
    <svg>
      <SchematicSymbol comp={comp} />
    </svg>,
  )
  return container.innerHTML
}

describe('symbol markup', () => {
  it.each(TYPES)('%s', (type) => {
    expect(VARIANTS.map((v) => markup({ type, x: 0, y: 0, ...v }))).toMatchSnapshot()
  })
})

describe('symbol geometry', () => {
  it.each(TYPES)('%s', (type) => {
    expect(VARIANTS.map((v) => ({ terminals: terminalLayout(type, v.params), bounds: localBounds(type, v.params) }))).toMatchSnapshot()
  })
})

const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })
const DEFS = {
  resistor: { type: 'resistor', label: 'Resistor', prefix: 'R', description: 'Ideal resistor', params: [p('r', 'Resistance', 'ohm', '50')] },
  inductor: { type: 'inductor', label: 'Inductor', prefix: 'L', description: 'Ideal inductor', params: [p('l', 'Inductance', 'nH', '1')] },
  port: { type: 'port', label: 'Port', prefix: 'P', description: 'A port', params: [p('num', 'Number'), p('z0', 'Impedance', 'ohm', '50')] },
  ground: { type: 'ground', label: 'Ground', prefix: 'GND', description: 'Ground', params: [] },
  node: { type: 'node', label: 'Node', prefix: 'N', terminals: ['n'], description: 'Node', params: [] },
  touchstone: { type: 'touchstone', label: 'Touchstone', prefix: 'TS', description: 'File', params: [p('path', 'File', '', '', { kind: 'path' }), p('nports', 'Ports', '', '3', { readonly: true })] },
  squid: { type: 'squid', label: 'SQUID', prefix: 'SQ', description: 'SQUID', params: [p('ic', 'Ic', 'nA', '100'), p('flux', 'Flux', '', '0.1')] },
  mutual: { type: 'mutual', label: 'Mutual', prefix: 'K', description: 'Couples', params: [p('l1', 'First', '', '', { kind: 'component', of: ['inductor'] }), p('k', 'k', '', '0.2')] },
  cpw: { type: 'cpw', label: 'CPW', prefix: 'CPW', description: 'Line', params: [p('w', 'Width', 'um', '10'), p('s', 'Gap', 'um', '6'), p('length', 'Length', 'mm', '2')] },
  isolator: {
    type: 'isolator',
    label: 'Isolator',
    prefix: 'ISO',
    description: 'Isolator',
    params: [p('source', 'From', '', '1', { kind: 'choice', options: [{ value: '1', label: '1 → 2' }, { value: '2', label: '2 → 1' }] })],
  },
}

function sheetDoc() {
  let doc = { name: 'x', components: [], wires: [] }
  const add = (type, x, y, params) => {
    const r = addComponent(doc, DEFS[type], x, y, params)
    doc = r.doc
    return r.id
  }
  add('port', -100, 0)
  add('resistor', 0, 0)
  add('squid', 140, 0)
  add('ground', 260, 60)
  add('touchstone', 0, 160, { nports: '3' })
  add('inductor', 200, 160)
  add('mutual', 300, 200, { l1: 'L1' })
  add('cpw', -40, 280)
  add('isolator', 200, 280)
  doc = { ...doc, components: doc.components.map((c) => (c.id === 'SQ1' ? { ...c, rotation: 90 } : c.id === 'L1' ? { ...c, mirror: true, rotation: 180 } : c)) }
  doc = addWire(doc, { component: 'P1', terminal: 'p' }, { component: 'R1', terminal: '1' })
  doc = addWire(doc, { component: 'R1', terminal: '2' }, { component: 'SQ1', terminal: '1' })
  doc = addWire(doc, { component: 'SQ1', terminal: '2' }, { component: 'GND1', terminal: 'g' })
  doc = addWire(doc, { component: 'TS1', terminal: '3' }, { component: 'L1', terminal: '1' })
  doc = { ...doc, wires: doc.wires.map((w) => (w.id === 'w4' ? { ...w, route: 'vh' } : w)) }
  doc = addWire(doc, { component: 'CPW1', terminal: '2' }, { component: 'ISO1', terminal: '1' })
  doc = addNode(doc, DEFS.node, 100, 160).doc
  return doc
}

describe('sheet markup', () => {
  it('a sheet with parts, wires, labels, a selection and a failing part', () => {
    const doc = sheetDoc()
    const { container } = render(
      <SchematicCanvas doc={doc} defs={DEFS} selection={{ components: ['R1', 'TS1'], wires: ['w2'] }} onChange={() => {}} errorComponent="SQ1" />,
    )
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('placing a part: the ghost follows the pointer and the hint changes', () => {
    const doc = sheetDoc()
    const { container } = render(<SchematicCanvas doc={doc} defs={DEFS} placing={{ type: 'touchstone', params: { nports: '4' } }} onChange={() => {}} />)
    fireEvent.mouseMove(screen.getByTestId('schematic-canvas'), { clientX: 133, clientY: 77 })
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('an open wire draws the draft and the wiring hint', () => {
    const doc = sheetDoc()
    const { container } = render(<SchematicCanvas doc={doc} defs={DEFS} onChange={() => {}} />)
    const term = container.querySelector('[data-terminal="CPW1:1"] .sch-term-hit')
    fireEvent.mouseDown(term, { button: 0, clientX: 8, clientY: 328 })
    fireEvent.mouseUp(window, { clientX: 8, clientY: 328 })
    fireEvent.mouseMove(screen.getByTestId('schematic-canvas'), { clientX: 300, clientY: 400 })
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('labels and wires through points', () => {
    const doc = sheetDoc()
    const labels = doc.components.map((c) => ({ id: c.id, text: `${c.id} some value` }))
    expect([...placeLabels(doc, labels).entries()]).toMatchSnapshot()
    expect([wiresThrough(doc, { x: 100, y: 160 }), wiresThrough(doc, { x: -60, y: 0 }), wiresThrough(doc, { x: 200, y: 300 })]).toMatchSnapshot()
  })
})

function sheetState(doc, selection) {
  return {
    doc,
    set: () => {},
    commit: () => {},
    defs: DEFS,
    selection,
    setSelection: () => {},
    selectedComp: selection.components.length === 1 ? doc.components.find((c) => c.id === selection.components[0]) : null,
    selectedWire: !selection.components.length && selection.wires.length === 1 ? doc.wires.find((w) => w.id === selection.wires[0]) : null,
    renameSelected: () => null,
    deleteSelection: () => {},
  }
}

describe('properties markup', () => {
  it.each([
    ['one part', { components: ['TS1'], wires: [] }],
    ['a part with a free terminal', { components: ['L1'], wires: [] }],
    ['a component picker', { components: ['K1'], wires: [] }],
    ['a choice', { components: ['ISO1'], wires: [] }],
    ['several parts', { components: ['R1', 'L1'], wires: [] }],
    ['a wire', { components: [], wires: ['w4'] }],
    ['nothing', { components: [], wires: [] }],
  ])('%s', (_, selection) => {
    const doc = sheetDoc()
    const { container } = render(
      <Properties sheet={sheetState(doc, selection)} derived={[{ label: 'f', value: 1.23456789, unit: 'GHz' }, { label: 'Z', value: null, unit: 'ohm' }]} help={<p>help</p>} />,
    )
    expect(container.innerHTML).toMatchSnapshot()
  })
})

describe('engine documents', () => {
  const inputs = [undefined, null, 'text', 3, {}, { name: '' }, { name: 7 }, { name: 'a', engine: 'jc' }, { name: 'b', components: [{ id: 'R1' }], wires: [{ id: 'w1' }], hb: { npump: '3', pumps: [{ freq: '5' }, {}, {}] }, settings: { diag: 'dense' }, substrate: { h: '1' }, sweep: { points: '3' } }, { settings: { diag: 'weird' } }]
  it.each([
    ['skrf', skrf],
    ['jc', jc],
    ['scq', scq],
  ])('%s', (_, m) => {
    expect(inputs.map((raw) => [m.normalizeDoc(raw), m.isOwnDoc(raw)])).toMatchSnapshot()
  })
})
