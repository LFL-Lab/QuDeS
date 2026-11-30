import { describe, expect, it } from 'vitest'
import {
  addComponent,
  addWire,
  connectedTerminals,
  docBounds,
  dragComponents,
  addNode,
  copyComponents,
  duplicateComponents,
  pasteComponents,
  wiresThrough,
  fitView,
  isValidId,
  mirrorComponents,
  moveComponents,
  nextId,
  normalizeSheet,
  pruneWires,
  removeItems,
  renameComponent,
  rotateComponents,
  setParam,
  setParams,
  snap,
  toggleRoute,
  wirePoints,
} from './schematicDoc.js'

// The sheet of a Schematic document and its edits, which are the same for both engines. Pure functions on
// { components, wires } (plus whatever else the engine's document holds, carried along); the document is what is sent to
// the backend (services/schematic/), so ids, terminals and parameter text have to be exactly what it validates.

const emptyDoc = (name = 'schematic') => ({ name, extra: { kept: true }, components: [], wires: [] })

const DEFS = {
  resistor: { type: 'resistor', prefix: 'R', params: [{ key: 'r', default: '50' }] },
  port: { type: 'port', prefix: 'P', params: [{ key: 'num', default: '' }, { key: 'z0', default: '50' }] },
  ground: { type: 'ground', prefix: 'GND', params: [] },
  touchstone: { type: 'touchstone', prefix: 'X', params: [{ key: 'path', default: '' }, { key: 'nports', default: '2' }] },
}
const t = (component, terminal) => ({ component, terminal })

function twoResistors() {
  let doc = emptyDoc()
  doc = addComponent(doc, DEFS.resistor, 0, 0).doc
  doc = addComponent(doc, DEFS.resistor, 100, 0).doc
  return addWire(doc, t('R1', '2'), t('R2', '1'))
}

describe('the sheet of a document read from storage or a file', () => {
  it('is defaulted, so the page never meets a bad shape', () => {
    expect(normalizeSheet(null)).toEqual({ components: [], wires: [] })
    const d = normalizeSheet({
      components: [{ id: 'R1', type: 'resistor' }],
      wires: [{ id: 'w1', a: t('R1', '1'), b: t('R1', '2') }],
      ignored: 1,
    })
    expect(d.components[0]).toMatchObject({ rotation: 0, mirror: false, x: 0, y: 0, params: {} })
    expect(d.wires[0].route).toBe('hv')
    expect(d).not.toHaveProperty('ignored')
    expect(normalizeSheet({ components: 'nope', wires: 3 })).toEqual({ components: [], wires: [] })
  })

  it('edits keep what the engine put in the document besides the sheet', () => {
    const { doc } = addComponent(emptyDoc(), DEFS.resistor, 0, 0)
    expect(doc.extra).toEqual({ kept: true })
    expect(removeItems(doc, ['R1']).extra).toEqual({ kept: true })
    expect(setParam(doc, 'R1', 'r', '5').extra).toEqual({ kept: true })
  })
})

describe('placing components', () => {
  it('names them from the type prefix with the lowest free number', () => {
    const a = addComponent(emptyDoc(), DEFS.resistor, 0, 0)
    const b = addComponent(a.doc, DEFS.resistor, 0, 0)
    expect([a.id, b.id]).toEqual(['R1', 'R2'])
    const c = addComponent(removeItems(b.doc, ['R1']), DEFS.resistor, 0, 0)
    expect(c.id).toBe('R1')
    expect(nextId(emptyDoc(), 'GND')).toBe('GND1')
  })

  it('snaps the position to the grid and takes the parameter defaults', () => {
    const { doc } = addComponent(emptyDoc(), DEFS.resistor, 33, 47)
    expect(doc.components[0]).toMatchObject({ x: 40, y: 40, rotation: 0, mirror: false, params: { r: '50' } })
    expect(snap(9)).toBe(0)
    expect(snap(11)).toBe(20)
  })

  it('lets the caller override parameters (a Touchstone block placed from a file)', () => {
    const { doc } = addComponent(emptyDoc(), DEFS.touchstone, 0, 0, { path: 'D:/a.s4p', nports: '4' })
    expect(doc.components[0].params).toEqual({ path: 'D:/a.s4p', nports: '4' })
  })

  it('numbers ports with the lowest free number', () => {
    let doc = addComponent(emptyDoc(), DEFS.port, 0, 0).doc
    doc = addComponent(doc, DEFS.port, 0, 40).doc
    expect(doc.components.map((c) => c.params.num)).toEqual(['1', '2'])
    doc = removeItems(doc, ['P1'])
    expect(addComponent(doc, DEFS.port, 0, 80).doc.components.at(-1).params.num).toBe('1')
  })
})

describe('moving, turning, editing', () => {
  it('moves and snaps, from where a drag began', () => {
    const doc = twoResistors()
    expect(moveComponents(doc, ['R1'], 20, 40).components[0]).toMatchObject({ x: 20, y: 40 })
    const dragged = dragComponents(doc, ['R2'], 33, 7)
    expect(dragged.components[1]).toMatchObject({ x: 140, y: 0 })
    expect(doc.components[1]).toMatchObject({ x: 100, y: 0 }) // the start is untouched
    expect(dragComponents(dragged, ['R2'], 0, 0).components[1].x).toBe(140)
  })

  it('rotates in quarter turns and mirrors, only the chosen ones', () => {
    let doc = twoResistors()
    doc = rotateComponents(rotateComponents(doc, ['R1']), ['R1'])
    expect(doc.components.map((c) => c.rotation)).toEqual([180, 0])
    expect(rotateComponents(rotateComponents(doc, ['R1']), ['R1']).components[0].rotation).toBe(0)
    expect(mirrorComponents(doc, ['R2']).components.map((c) => c.mirror)).toEqual([false, true])
  })

  it('sets parameters as text', () => {
    const doc = setParam(twoResistors(), 'R2', 'r', '1.5k')
    expect(doc.components[1].params.r).toBe('1.5k')
    expect(doc.components[0].params.r).toBe('50')
  })

  it('drops wires to terminals a block no longer has', () => {
    let doc = addComponent(emptyDoc(), DEFS.touchstone, 0, 0, { nports: '4' }).doc
    doc = addComponent(doc, DEFS.resistor, 200, 0).doc
    doc = addWire(addWire(doc, t('X1', '4'), t('R1', '1')), t('X1', '1'), t('R1', '2'))
    const fewer = setParams(doc, 'X1', { nports: '2' })
    expect(fewer.wires.map((w) => w.a.terminal)).toEqual(['1'])
    expect(pruneWires(fewer)).toBe(fewer)
  })
})

describe('renaming', () => {
  it('moves the wires with the component', () => {
    const r = renameComponent(twoResistors(), 'R1', 'Rload')
    expect(r.doc.components[0].id).toBe('Rload')
    expect(r.doc.wires[0].a).toEqual(t('Rload', '2'))
  })

  it.each([
    ['1bad', /should start with a letter/],
    ['has space', /should start with a letter/],
    ['GND', /should start with a letter/],
    ['R2', /already used/],
  ])('refuses %s', (name, message) => {
    expect(renameComponent(twoResistors(), 'R1', name).error).toMatch(message)
  })

  it('treats the same name as no change', () => {
    const doc = twoResistors()
    expect(renameComponent(doc, 'R1', 'R1').doc).toBe(doc)
    expect(isValidId('Q_1')).toBe(true)
    expect(isValidId('_Q')).toBe(false)
  })
})

describe('wires', () => {
  it('joins two terminals once, in either direction, and never a terminal to itself', () => {
    const doc = twoResistors()
    expect(doc.wires).toHaveLength(1)
    expect(addWire(doc, t('R2', '1'), t('R1', '2'))).toBe(doc)
    expect(addWire(doc, t('R1', '2'), t('R2', '1'))).toBe(doc)
    expect(addWire(doc, t('R1', '1'), t('R1', '1'))).toBe(doc)
    expect(addWire(doc, t('R1', '1'), t('R2', '2')).wires).toHaveLength(2)
  })

  it('numbers new wires without clashing after deletions', () => {
    let doc = twoResistors()
    doc = addWire(doc, t('R1', '1'), t('R2', '2'))
    doc = removeItems(doc, [], ['w1'])
    doc = addWire(doc, t('R1', '1'), t('R2', '1'))
    expect(new Set(doc.wires.map((w) => w.id)).size).toBe(doc.wires.length)
  })

  it('removes a component with its wires, and a wire alone', () => {
    const doc = twoResistors()
    expect(removeItems(doc, ['R1']).wires).toEqual([])
    expect(removeItems(doc, [], ['w1']).components).toHaveLength(2)
    expect(removeItems(doc, [], ['w1']).wires).toEqual([])
  })

  it('flips the bend and lists the wired terminals', () => {
    const doc = twoResistors()
    expect(toggleRoute(doc, 'w1').wires[0].route).toBe('vh')
    expect(toggleRoute(toggleRoute(doc, 'w1'), 'w1').wires[0].route).toBe('hv')
    expect([...connectedTerminals(doc)].sort()).toEqual(['R1:2', 'R2:1'])
  })

  it('draws straight when aligned and with one bend otherwise', () => {
    const p = { x: 0, y: 0 }
    expect(wirePoints(p, { x: 40, y: 0 })).toHaveLength(2)
    expect(wirePoints(p, { x: 40, y: 20 }, 'hv')[1]).toEqual({ x: 40, y: 0 })
    expect(wirePoints(p, { x: 40, y: 20 }, 'vh')[1]).toEqual({ x: 0, y: 20 })
  })
})

describe('duplicating', () => {
  it('copies components with new names, offset, with the wires between them and a fresh port number', () => {
    let doc = addComponent(emptyDoc(), DEFS.port, 0, 0).doc
    doc = addComponent(doc, DEFS.resistor, 100, 0).doc
    doc = addWire(doc, t('P1', 'p'), t('R1', '1'))
    const r = duplicateComponents(doc, ['P1', 'R1'], (type) => DEFS[type])
    expect(r.ids).toEqual(['P2', 'R2'])
    expect(r.doc.components).toHaveLength(4)
    expect(r.doc.components[2]).toMatchObject({ id: 'P2', x: 40, y: 40, params: { num: '2' } })
    expect(r.doc.wires.at(-1)).toMatchObject({ a: t('P2', 'p'), b: t('R2', '1') })
    expect(doc.components).toHaveLength(2)
  })

  it('leaves out wires that go to parts that were not copied', () => {
    const r = duplicateComponents(twoResistors(), ['R1'], (type) => DEFS[type])
    expect(r.doc.wires).toHaveLength(1)
    expect(duplicateComponents(twoResistors(), [], (type) => DEFS[type]).ids).toEqual([])
  })
})

describe('nodes on wires', () => {
  const NODE = { type: 'node', prefix: 'N', terminals: ['n'], params: [] }
  const R_1_to_2 = () => {
    let doc = addComponent(emptyDoc(), DEFS.resistor, 0, 0).doc // R1: (-40,0) (40,0)
    doc = addComponent(doc, DEFS.resistor, 200, 0).doc // R2: (160,0) (240,0)
    return addWire(doc, t('R1', '2'), t('R2', '1'))
  }
  const pairs = (d) => d.wires.map((w) => `${w.a.component}:${w.a.terminal}>${w.b.component}:${w.b.terminal}`)

  it('cuts the wire a node is placed on and joins both halves to it', () => {
    const doc = R_1_to_2()
    const y = doc.components[0].y
    const r = addNode(doc, NODE, 100, y)
    expect(r.split).toBe(1)
    expect(r.id).toBe('N1')
    expect(pairs(r.doc)).toEqual(['R1:2>N1:n', 'N1:n>R2:1'])
  })

  it('leaves wires alone when the node is beside them or on one of their ends', () => {
    const doc = R_1_to_2()
    const y = doc.components[0].y
    expect(addNode(doc, NODE, 100, y + 60).split).toBe(0)
    expect(pairs(addNode(doc, NODE, 100, y + 60).doc)).toEqual(['R1:2>R2:1'])
    expect(wiresThrough(doc, { x: 40, y })).toEqual([]) // the end of the wire is not "through"
    expect(wiresThrough(doc, { x: 100, y })).toEqual(['w1'])
  })

  it('cuts every wire through the point, so a node where two lines cross joins them', () => {
    let doc = addComponent(emptyDoc(), DEFS.resistor, 0, 0).doc // R1: (-40,0) (40,0)
    doc = addComponent(doc, DEFS.resistor, 200, 0).doc // R2: (160,0) (240,0)
    doc = addComponent(doc, DEFS.resistor, 100, -100).doc // R3: (60,-100) (140,-100)
    doc = addComponent(doc, DEFS.resistor, 100, 100).doc // R4: (60,100) (140,100)
    doc = addWire(doc, t('R1', '2'), t('R2', '1')) // horizontal, y = 0
    doc = addWire(doc, t('R3', '1'), t('R4', '1')) // vertical at x = 60, from y = -100 to 100
    const r = addNode(doc, NODE, 60, 0)
    expect(r.split).toBe(2)
    expect(r.doc.wires).toHaveLength(4)
  })

  it('keeps the bend of a cut wire', () => {
    let doc = addComponent(emptyDoc(), DEFS.resistor, 0, 0).doc
    doc = addComponent(doc, DEFS.resistor, 100, 60).doc // R2: (60,60) (140,60)
    doc = addWire(doc, t('R1', '2'), t('R2', '1')) // hv: (40,0) -> (60,0) -> (60,60)
    const r = addNode(doc, NODE, 60, 20)
    expect(r.split).toBe(1)
    expect(r.doc.wires.every((w) => w.route === 'hv')).toBe(true)
  })
})

describe('copy and paste', () => {
  it('keeps a snapshot that survives later edits, and pastes it again and again with new names', () => {
    let doc = addComponent(emptyDoc(), DEFS.port, 0, 0).doc
    doc = addComponent(doc, DEFS.resistor, 100, 0).doc
    doc = addWire(doc, t('P1', 'p'), t('R1', '1'))
    const copied = copyComponents(doc, ['P1', 'R1'])
    const later = { ...doc, components: doc.components.slice(1), wires: [] } // the originals are gone
    const once = pasteComponents(later, copied, (type) => DEFS[type])
    expect(once.ids).toEqual(['P1', 'R2'])
    expect(once.doc.wires).toHaveLength(1)
    const twice = pasteComponents(once.doc, copied, (type) => DEFS[type], 80)
    expect(twice.ids).toEqual(['P2', 'R3'])
    expect(twice.doc.components.at(-1)).toMatchObject({ x: 180, y: 80 })
    expect(twice.doc.wires.at(-1)).toMatchObject({ a: t('P2', 'p'), b: t('R3', '1') })
  })

  it('keeps the bend of a wire, and skips parts the library does not have', () => {
    let doc = addComponent(emptyDoc(), DEFS.resistor, 0, 0).doc
    doc = addComponent(doc, DEFS.resistor, 100, 40).doc
    doc = toggleRoute(addWire(doc, t('R1', '2'), t('R2', '1')), 'w1')
    const r = pasteComponents(doc, copyComponents(doc, ['R1', 'R2']), (type) => DEFS[type])
    expect(r.doc.wires.at(-1).route).toBe('vh')
    expect(pasteComponents(doc, copyComponents(doc, ['R1']), () => undefined).ids).toEqual([])
    expect(pasteComponents(doc, null, (type) => DEFS[type]).ids).toEqual([])
  })
})

describe('fitting the view', () => {
  it('has no box for an empty sheet and a box around everything otherwise', () => {
    expect(docBounds(emptyDoc())).toBeNull()
    const b = docBounds(twoResistors())
    expect(b.x0).toBeLessThan(0)
    expect(b.x1).toBeGreaterThan(100)
    expect(docBounds(twoResistors(), ['R1']).x1).toBeLessThan(b.x1)
  })

  it('centers the box and never zooms in past 1.5', () => {
    const v = fitView({ x0: 0, y0: 0, x1: 40, y1: 20 }, 800, 600)
    expect(v.k).toBe(1.5)
    expect(v.x + 20 * v.k).toBeCloseTo(400)
    expect(v.y + 10 * v.k).toBeCloseTo(300)
    const big = fitView({ x0: 0, y0: 0, x1: 4000, y1: 100 }, 800, 600)
    expect(big.k).toBeLessThan(0.25)
  })

  it('falls back to a plain view when there is nothing to fit or no size yet', () => {
    expect(fitView(null, 800, 600)).toEqual({ x: 48, y: 48, k: 1 })
    expect(fitView({ x0: 0, y0: 0, x1: 40, y1: 20 }, 0, 0)).toEqual({ x: 48, y: 48, k: 1 })
  })
})

describe('components that name other components', () => {
  const MUTUAL = { type: 'mutual', prefix: 'K', params: [{ key: 'l1', default: '' }, { key: 'l2', default: '' }, { key: 'k', default: '0.1' }] }
  const IND = { type: 'inductor', prefix: 'L', params: [{ key: 'l', default: '10' }] }

  function coupled() {
    let doc = addComponent(emptyDoc(), IND, 0, 0).doc
    doc = addComponent(doc, IND, 100, 0).doc
    doc = addComponent(doc, MUTUAL, 50, 80, { l1: 'L1', l2: 'L2' }).doc
    return doc
  }

  it('follow a rename', () => {
    const r = renameComponent(coupled(), 'L1', 'Lres')
    expect(r.doc.components.find((c) => c.type === 'mutual').params).toMatchObject({ l1: 'Lres', l2: 'L2' })
  })

  it('lose the reference when the part is deleted, and keep the rest', () => {
    const doc = removeItems(coupled(), ['L2'])
    expect(doc.components.find((c) => c.type === 'mutual').params).toMatchObject({ l1: 'L1', l2: '', k: '0.1' })
  })

  it('a copy names the same parts and is its own component', () => {
    const r = duplicateComponents(coupled(), ['K1'], (type) => ({ mutual: MUTUAL, inductor: IND })[type])
    expect(r.ids).toEqual(['K2'])
    expect(r.doc.components.find((c) => c.id === 'K2').params).toMatchObject({ l1: 'L1', l2: 'L2' })
  })
})
