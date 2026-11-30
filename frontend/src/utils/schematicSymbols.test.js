import { describe, expect, it } from 'vitest'
import {
  GRID,
  QUBIT_BLOCKS,
  localBounds,
  symbolTransform,
  terminalLayout,
  terminalPoint,
  toWorld,
  valueLabel,
  worldBounds,
  worldTerminals,
} from './schematicSymbols.js'

// Symbol geometry: where each component's terminals are in its own frame, how a placed component (position, rotation,
// mirror) maps them onto the sheet, and the text written under it. The terminal names must be the backend's
// (services/schematic/skrf/catalog.py, jc/catalog.py and scq/catalog.py).

const comp = (over = {}) => ({ id: 'X1', type: 'resistor', x: 100, y: 60, rotation: 0, mirror: false, params: {}, ...over })

describe('terminal layout', () => {
  it.each(['resistor', 'capacitor', 'inductor', 'jj', 'squid', 'tline', 'cpw', 'mline'])('%s has terminals 1 and 2 on the horizontal axis', (type) => {
    expect(terminalLayout(type)).toEqual([
      { id: '1', x: -40, y: 0 },
      { id: '2', x: 40, y: 0 },
    ])
  })

  it('has the single-terminal parts at their origin with the backend names', () => {
    expect(terminalLayout('port')).toEqual([{ id: 'p', x: 0, y: 0 }])
    expect(terminalLayout('ground')).toEqual([{ id: 'g', x: 0, y: 0 }])
    expect(terminalLayout('node')).toEqual([{ id: 'n', x: 0, y: 0 }])
    expect(terminalLayout('open')).toEqual([{ id: 'o', x: 0, y: 0 }])
    expect(terminalLayout('warp_drive')).toEqual([])
  })

  it('puts a Touchstone block\'s first half of the ports on the left and the rest on the right', () => {
    const t = terminalLayout('touchstone', { nports: '4' })
    expect(t.map((u) => [u.id, u.x])).toEqual([['1', -40], ['2', -40], ['3', 40], ['4', 40]])
    expect(t[1].y - t[0].y).toBe(GRID)
    expect(terminalLayout('touchstone', { nports: '3' }).map((u) => u.x)).toEqual([-40, -40, 40])
    expect(terminalLayout('touchstone', { nports: '1' })).toHaveLength(1)
  })

  it('reads the port count defensively', () => {
    expect(terminalLayout('touchstone', { nports: 'lots' })).toHaveLength(2)
    expect(terminalLayout('touchstone', {})).toHaveLength(2)
    expect(terminalLayout('touchstone', { nports: '99' })).toHaveLength(64)
    expect(terminalLayout('touchstone', { nports: '0' })).toHaveLength(1)
  })
})

describe('placing a symbol on the sheet', () => {
  it('moves by the component position', () => {
    expect(terminalPoint(comp(), '2')).toEqual({ x: 140, y: 60 })
  })

  it('turns clockwise on screen in quarter steps', () => {
    const at = (rotation) => toWorld(comp({ rotation, x: 0, y: 0 }), { x: 40, y: 0 })
    expect(at(0)).toEqual({ x: 40, y: 0 })
    expect(at(90)).toEqual({ x: 0, y: 40 }) // right end swings down
    expect(at(180)).toEqual({ x: -40, y: 0 })
    expect(at(270)).toEqual({ x: 0, y: -40 })
    expect(at(450)).toEqual(at(90))
    expect(at(-90)).toEqual(at(270))
  })

  it('mirrors left-right before turning', () => {
    expect(toWorld(comp({ mirror: true, x: 0, y: 0 }), { x: 40, y: 0 })).toEqual({ x: -40, y: 0 })
    expect(toWorld(comp({ mirror: true, rotation: 90, x: 0, y: 0 }), { x: 40, y: 0 })).toEqual({ x: 0, y: -40 })
  })

  it('gives the terminals in world coordinates, keeping their local position', () => {
    const t = worldTerminals(comp({ rotation: 90 }))
    expect(t.map((u) => [u.id, u.x, u.y])).toEqual([['1', 100, 20], ['2', 100, 100]])
    expect(t[0].local).toEqual({ x: -40, y: 0 })
    expect(terminalPoint(comp(), '9')).toBeNull()
  })

  it('draws with the same transform: translate, rotate, then mirror', () => {
    expect(symbolTransform(comp({ rotation: 90, mirror: true }))).toBe('translate(100 60) rotate(90) scale(-1 1)')
    expect(symbolTransform(comp())).toBe('translate(100 60) rotate(0) scale(1 1)')
  })

  it('has a box that follows the rotation', () => {
    const flat = worldBounds(comp({ x: 0, y: 0 }))
    const upright = worldBounds(comp({ x: 0, y: 0, rotation: 90 }))
    expect(flat.x1 - flat.x0).toBeGreaterThan(flat.y1 - flat.y0)
    expect(upright.y1 - upright.y0).toBeGreaterThan(upright.x1 - upright.x0)
    expect(localBounds('touchstone', { nports: '8' }).y1).toBeGreaterThan(localBounds('touchstone', { nports: '2' }).y1)
  })
})

describe('value label', () => {
  const def = (params) => ({ params })
  it('shows a bare number with its unit and a typed one as it was typed', () => {
    const r = def([{ key: 'r', unit: 'ohm' }])
    expect(valueLabel(comp({ params: { r: '100' } }), r)).toBe('100 Ω')
    expect(valueLabel(comp({ params: { r: '1.5k' } }), r)).toBe('1.5k')
    expect(valueLabel(comp({ params: { r: '' } }), r)).toBe('')
  })

  it('combines the junction and CPW parameters', () => {
    expect(valueLabel(comp({ type: 'squid', params: { ic: '60', flux: '0.25' } }), def([{ key: 'ic', unit: 'nA' }, { key: 'flux', unit: '' }]))).toBe('60 nA · Φ=0.25')
    const cpw = def([{ key: 'w', unit: 'um' }, { key: 's', unit: 'um' }, { key: 'length', unit: 'um' }])
    expect(valueLabel(comp({ type: 'cpw', params: { w: '10', s: '6', length: '2000' } }), cpw)).toBe('10 µm/6 µm · 2000 µm')
  })

  it('has nothing to say for parts without values or without a definition', () => {
    expect(valueLabel(comp({ type: 'ground' }), def([]))).toBe('')
    expect(valueLabel(comp(), undefined)).toBe('')
  })
})

// The two engines' libraries (services/schematic/skrf/catalog.py, jc/catalog.py): the terminal ids of every type, in the
// order the backend lists them. A type the drawing table does not know would be placeable and impossible to wire.
const SKRF_TERMINALS = {
  port: ['p'], ground: ['g'], node: ['n'], open: ['o'], short: ['s'], match: ['m'], load: ['l'],
  delay_open: ['t'], delay_short: ['t'], delay_load: ['t'],
  resistor: ['1', '2'], capacitor: ['1', '2'], inductor: ['1', '2'], capacitor_q: ['1', '2'], inductor_q: ['1', '2'], series_z: ['1', '2'], shunt_y: ['1', '2'],
  jj: ['1', '2'], squid: ['1', '2'],
  thru: ['1', '2'], tee: ['1', '2', '3'], attenuator: ['1', '2'], isolator: ['1', '2'], impedance_mismatch: ['1', '2'], lossless_mismatch: ['1', '2'],
  tline: ['1', '2'], cpw: ['1', '2'], mline: ['1', '2'], coax: ['1', '2'], rect_wg: ['1', '2'], circ_wg: ['1', '2'], freespace: ['1', '2'], distributed: ['1', '2'], defined_line: ['1', '2'],
  hybrid: ['1', '2', '3', '4'], quad_hybrid: ['1', '2', '3', '4'], hybrid180: ['1', '2', '3', '4'], coupler: ['1', '2', '3', '4'], dual_coupler: ['1', '2', '3', '4'],
}
const JC_TERMINALS = { port: ['p'], ground: ['g'], node: ['n'], resistor: ['1', '2'], capacitor: ['1', '2'], inductor: ['1', '2'], jj: ['1', '2'], squid: ['1', '2'], mutual: [] }

const SCQ_TERMINALS = {
  ground: ['g'], node: ['n'], capacitor: ['1', '2'], inductor: ['1', '2'], jj: ['1', '2'], jj2: ['1', '2'], jjn: ['1', '2'], jjs: ['1', '2'], ml: [], circuit: [], coupling: ['1', '2'],
  transmon: ['l'], tunable_transmon: ['l'], fluxonium: ['l'], flux_qubit: ['l'], zeropi: ['l'], full_zeropi: ['l'], cos2phi: ['l'], generic_qubit: ['l'], oscillator: ['l'],
  kerr_oscillator: ['l'],
}

describe('the element libraries of the three engines', () => {
  it.each(Object.entries({ ...SKRF_TERMINALS, ...JC_TERMINALS, ...SCQ_TERMINALS }))('%s has the backend terminals', (type, ids) => {
    expect(terminalLayout(type, {}).map((t) => t.id).sort()).toEqual([...ids].sort())
    if (ids.length) {
      const b = localBounds(type, {})
      for (const t of terminalLayout(type, {})) expect(t.x >= b.x0 - 2 && t.x <= b.x1 + 2 && t.y >= b.y0 - 2 && t.y <= b.y1 + 2).toBe(true)
    }
  })

  it('numbers an N-way splitter\'s terminals by its port count, at least three', () => {
    expect(terminalLayout('splitter', { n: '5' }).map((t) => t.id)).toEqual(['1', '2', '3', '4', '5'])
    expect(terminalLayout('splitter', { n: '1' })).toHaveLength(3)
    expect(terminalLayout('splitter', { n: 'many' })).toHaveLength(4)
    expect(terminalLayout('splitter', { n: '99' })).toHaveLength(16)
  })

  it('draws a coupler with its ports 1 and 4 on the left and 2 and 3 on the right (a dual coupler: 1, 3 and 2, 4)', () => {
    const side = (type) => Object.fromEntries(terminalLayout(type, {}).map((t) => [t.id, t.x < 0 ? 'L' : 'R']))
    expect(side('coupler')).toEqual({ 1: 'L', 4: 'L', 2: 'R', 3: 'R' })
    expect(side('dual_coupler')).toEqual({ 1: 'L', 3: 'L', 2: 'R', 4: 'R' })
  })

  it('draws a scqubits block to the right of its link terminal, in a box that holds its drawing', () => {
    for (const type of QUBIT_BLOCKS) {
      expect(terminalLayout(type, {})).toEqual([{ id: 'l', x: 0, y: 0 }])
      const b = localBounds(type, {})
      expect(b.x0).toBeLessThanOrEqual(0)
      expect(b.x1).toBeGreaterThan(60)
      expect(b.y1 - b.y0).toBeGreaterThanOrEqual(36)
    }
    expect(QUBIT_BLOCKS).toHaveLength(10)
    expect(localBounds('circuit', {})).toEqual(localBounds('mutual', {}))
  })

  it('draws a termination to the right of its terminal', () => {
    for (const type of ['open', 'short', 'match', 'load', 'delay_open', 'delay_short', 'delay_load']) {
      const b = localBounds(type, {})
      expect(b.x0).toBeLessThanOrEqual(0)
      expect(b.x1).toBeGreaterThan(20)
    }
  })

  it('writes the energies of scqubits parts and blocks under them with their names', () => {
    const def = (...keys) => ({ params: keys.map((key) => ({ key, unit: 'GHz' })) })
    expect(valueLabel(comp({ type: 'capacitor', params: { ec: '0.3' } }), def('ec'))).toBe('EC=0.3')
    expect(valueLabel(comp({ type: 'capacitor', params: { ec: '80fF' } }), def('ec'))).toBe('EC=80fF')
    expect(valueLabel(comp({ type: 'jj', params: { ej: '15', ecj: '100' } }), def('ej', 'ecj'))).toBe('EJ=15')
    expect(valueLabel(comp({ type: 'jj2', params: { ej: '15', ej2: '2' } }), def('ej', 'ej2'))).toBe('EJ=15 · EJ2=2')
    expect(valueLabel(comp({ type: 'transmon', params: { EJ: '15', EC: '0.3' } }), def('EJ', 'EC'))).toBe('EJ=15 · EC=0.3')
    expect(valueLabel(comp({ type: 'oscillator', params: { E_osc: '6' } }), def('E_osc'))).toBe('f=6')
    expect(valueLabel(comp({ type: 'coupling', params: { g: '0.1' } }), def('g'))).toBe('g=0.1')
    expect(valueLabel(comp({ type: 'ml', params: { eml: '10' } }), def('eml'))).toBe('EML=10')
    expect(valueLabel(comp({ type: 'circuit', params: { part: 'J1' } }), def('part'))).toBe('')
  })

  it('writes the values of the transmission line, junction and capacitor elements under them', () => {
    const def = (keys) => ({ params: keys.map(([key, unit]) => ({ key, unit })) })
    expect(valueLabel(comp({ type: 'capacitor_q', params: { c: '400', q: '80' } }), def([['c', 'fF'], ['q', '']]))).toBe('400 fF · Q=80')
    expect(valueLabel(comp({ type: 'load', params: { gamma: '0.3+0.4j' } }), def([['gamma', '']]))).toBe('Γ=0.3+0.4j')
    expect(valueLabel(comp({ type: 'splitter', params: { n: '4' } }), def([['n', '']]))).toBe('N=4')
    expect(valueLabel(comp({ type: 'coupler', params: { coupling: '-10' } }), def([['coupling', 'dB']]))).toBe('-10 dB')
    expect(valueLabel(comp({ type: 'mutual', params: { k: '0.3' } }), def([['k', '']]))).toBe('k=0.3')
    expect(valueLabel(comp({ type: 'series_z', params: { r: '50', x: '-20' } }), def([['r', 'ohm'], ['x', 'ohm']]))).toBe('50 Ω · jX=-20')
  })
})
