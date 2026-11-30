import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SchematicCanvas from './SchematicCanvas.jsx'
import { addComponent, addWire } from '../utils/schematicDoc.js'

const emptyDoc = () => ({ name: 'schematic', components: [], wires: [] })

// The schematic sheet: draw / wire / move / select / delete. In jsdom the sheet has no size, so the view is the
// plain fallback (offset 48, scale 1): a sheet point (x, y) is at client (x + 48, y + 48).

const DEFS = {
  resistor: { type: 'resistor', label: 'Resistor', prefix: 'R', params: [{ key: 'r', label: 'Resistance', unit: 'ohm', default: '50' }] },
  port: { type: 'port', label: 'Port', prefix: 'P', params: [{ key: 'num', default: '' }, { key: 'z0', unit: 'ohm', default: '50' }] },
  ground: { type: 'ground', label: 'Ground', prefix: 'GND', params: [] },
  node: { type: 'node', label: 'Node', prefix: 'N', terminals: ['n'], params: [] },
}
const OFF = 48
const client = (x, y) => ({ clientX: x + OFF, clientY: y + OFF })
const t = (component, terminal) => ({ component, terminal })

function seeded() {
  let doc = emptyDoc()
  doc = addComponent(doc, DEFS.resistor, 0, 0).doc // R1: terminals at (-40,0) and (40,0)
  doc = addComponent(doc, DEFS.resistor, 200, 0).doc // R2: terminals at (160,0) and (240,0)
  return doc
}

function setup(initial = seeded(), extra = {}) {
  const log = { docs: [], opts: [], commits: 0, placed: [], canceled: 0, selections: [] }
  function Harness() {
    const [doc, setDoc] = useState(initial)
    const [sel, setSel] = useState({ components: [], wires: [] })
    return (
      <SchematicCanvas
        doc={doc}
        defs={DEFS}
        selection={sel}
        onSelect={(s) => {
          log.selections.push(s)
          setSel(s)
        }}
        onChange={(d, o) => {
          log.docs.push(d)
          log.opts.push(o)
          setDoc(d)
        }}
        onCommit={() => log.commits++}
        onPlace={(x, y, orient) => log.placed.push({ x, y, ...orient })}
        onCancelPlace={() => log.canceled++}
        {...extra}
      />
    )
  }
  const view = render(<Harness />)
  const canvas = screen.getByTestId('schematic-canvas')
  return { ...view, canvas, log, last: () => log.docs.at(-1) }
}

const termKeyOf = (x) => `${x.component}:${x.terminal}`
const comp = (c, id) => c.querySelector(`[data-comp="${id}"]`)
const term = (c, key) => c.querySelector(`[data-terminal="${key}"]`)

describe('drawing', () => {
  it('draws each component with its name and value, and its terminals', () => {
    const { container } = setup()
    expect(comp(container, 'R1')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-comp]')).toHaveLength(2)
    expect(screen.getByText('R1')).toBeInTheDocument()
    expect(screen.getAllByText(/50 Ω/)).toHaveLength(2)
    expect(term(container, 'R1:1')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-terminal]')).toHaveLength(4)
  })

  it('shows wired terminals filled and free ones hollow, and a wire between them', () => {
    const doc = addWire(seeded(), t('R1', '2'), t('R2', '1'))
    const { container } = setup(doc)
    expect(term(container, 'R1:2')).toHaveClass('wired')
    expect(term(container, 'R1:1')).not.toHaveClass('wired')
    expect(container.querySelector('[data-wire="w1"]')).toBeInTheDocument()
  })

  it('does not label nodes, grounds or opens', () => {
    let doc = addComponent(emptyDoc(), DEFS.ground, 0, 0).doc
    doc = addComponent(doc, DEFS.port, 100, 0).doc
    setup(doc)
    expect(screen.queryByText('GND1')).toBeNull()
    expect(screen.getByText('P1')).toBeInTheDocument()
  })

  it('marks the component with a problem', () => {
    const { container } = setup(seeded(), { errorComponent: 'R2' })
    expect(comp(container, 'R2')).toHaveClass('error')
    expect(comp(container, 'R1')).not.toHaveClass('error')
  })
})

describe('wiring', () => {
  it('joins two terminals by dragging from one onto the other', () => {
    const { container, log } = setup()
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseMove(window, client(100, 0))
    fireEvent.mouseUp(term(container, 'R2:1'))
    expect(log.docs).toHaveLength(1)
    expect(log.docs[0].wires).toMatchObject([{ a: t('R1', '2'), b: t('R2', '1') }])
    expect(container.querySelector('.sch-draft')).toBeNull()
  })

  it('joins two terminals by clicking one and then the other', () => {
    const { container, log } = setup()
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseUp(term(container, 'R1:2'))
    expect(log.docs).toHaveLength(0)
    expect(screen.getByText(/Click another terminal to finish the wire/)).toBeInTheDocument()
    fireEvent.mouseDown(term(container, 'R2:2'), { button: 0, ...client(240, 0) })
    expect(log.docs[0].wires[0]).toMatchObject({ a: t('R1', '2'), b: t('R2', '2') })
    expect(screen.queryByText(/Click another terminal/)).toBeNull()
  })

  it('ends a wire dropped on blank sheet in a junction node, which the next wire can start from', () => {
    const { container, canvas, log, last } = setup()
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseMove(window, client(120, 83))
    fireEvent.mouseUp(canvas, client(120, 83))
    expect(screen.queryByText(/Click another terminal/)).toBeNull()
    expect(log.docs).toHaveLength(1)
    expect(last().components.find((c) => c.id === 'N1')).toMatchObject({ type: 'node', x: 120, y: 80 })
    expect(last().wires).toHaveLength(1)
    expect(last().wires[0]).toMatchObject({ a: t('R1', '2'), b: t('N1', 'n') })
    // a second wire out of the new node
    fireEvent.mouseDown(term(container, 'N1:n'), { button: 0, ...client(120, 80) })
    fireEvent.mouseUp(term(container, 'R2:1'), client(160, 0))
    expect(last().wires).toHaveLength(2)
    expect(last().wires[1]).toMatchObject({ a: t('N1', 'n'), b: t('R2', '1') })
  })

  it('with a wire open by clicking, a click on blank sheet ends it in a junction and carries on from there', () => {
    const { container, canvas, log, last } = setup()
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseUp(term(container, 'R1:2'), client(40, 0))
    fireEvent.mouseDown(canvas, { button: 0, ...client(120, 83) })
    expect(last().components.find((c) => c.id === 'N1')).toMatchObject({ type: 'node', x: 120, y: 80 })
    expect(last().wires[0]).toMatchObject({ a: t('R1', '2'), b: t('N1', 'n') })
    expect(screen.getByText(/Click another terminal to finish the wire/)).toBeInTheDocument()
    fireEvent.mouseDown(term(container, 'R2:1'), { button: 0, ...client(160, 0) })
    expect(last().wires[1]).toMatchObject({ a: t('N1', 'n'), b: t('R2', '1') })
    expect(log.docs).toHaveLength(2)
  })

  it('makes no node when the drop is on a part, or barely leaves the terminal', () => {
    const { container, canvas, log } = setup(addWire(seeded(), t('R1', '2'), t('R2', '1')))
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseMove(window, client(200, 0))
    fireEvent.mouseUp(comp(container, 'R2'), client(200, 0))
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseMove(window, client(45, 3))
    fireEvent.mouseUp(canvas, client(45, 3))
    expect(log.docs).toHaveLength(0)
  })

  it('ends a wire dropped on another wire in a node that cuts that wire and joins the two', () => {
    const { container, log, last } = setup(addWire(seeded(), t('R1', '2'), t('R2', '1')))
    fireEvent.mouseDown(term(container, 'R2:2'), { button: 0, ...client(240, 0) })
    fireEvent.mouseMove(window, client(100, 0))
    fireEvent.mouseUp(container.querySelector('[data-wire="w1"]'), client(100, 0))
    expect(log.docs).toHaveLength(1)
    const pairs = last().wires.map((w) => [termKeyOf(w.a), termKeyOf(w.b)].join('>'))
    expect(pairs).toEqual(['R1:2>N1:n', 'N1:n>R2:1', 'R2:2>N1:n'])
  })

  it('cancels a wire with Escape, and never wires a terminal to itself', () => {
    const { container, log } = setup()
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseUp(term(container, 'R1:2'))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByText(/Click another terminal/)).toBeNull()
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    fireEvent.mouseUp(term(container, 'R1:2'))
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    expect(log.docs).toHaveLength(0)
  })

  it('flips the bend of a wire on double-click', () => {
    const { container, log } = setup(addWire(seeded(), t('R1', '2'), t('R2', '1')))
    fireEvent.doubleClick(container.querySelector('[data-wire="w1"]'))
    expect(log.docs[0].wires[0].route).toBe('vh')
  })
})

describe('selecting and moving', () => {
  it('selects a component by clicking it, and adds with shift', () => {
    const { container, log } = setup()
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, ...client(0, 0) })
    fireEvent.mouseUp(window)
    expect(log.selections.at(-1)).toEqual({ components: ['R1'], wires: [] })
    expect(comp(container, 'R1')).toHaveClass('selected')
    fireEvent.mouseDown(comp(container, 'R2'), { button: 0, shiftKey: true, ...client(200, 0) })
    fireEvent.mouseUp(window)
    expect(log.selections.at(-1).components).toEqual(['R1', 'R2'])
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, shiftKey: true, ...client(0, 0) })
    fireEvent.mouseUp(window)
    expect(log.selections.at(-1).components).toEqual(['R2'])
  })

  it('selects a wire by clicking it', () => {
    const { container, log } = setup(addWire(seeded(), t('R1', '2'), t('R2', '1')))
    fireEvent.mouseDown(container.querySelector('[data-wire="w1"]'), { button: 0 })
    fireEvent.mouseUp(window)
    expect(log.selections.at(-1)).toEqual({ components: [], wires: ['w1'] })
  })

  it('drags a component snapped to the grid, as one undo step', () => {
    const { container, log, last } = setup()
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, ...client(0, 0) })
    fireEvent.mouseMove(window, client(34, 22))
    fireEvent.mouseMove(window, client(47, 41))
    expect(last().components[0]).toMatchObject({ x: 40, y: 40 })
    expect(log.opts.every((o) => o?.transient)).toBe(true)
    expect(log.commits).toBe(0)
    fireEvent.mouseUp(window)
    expect(log.commits).toBe(1)
    expect(last().components[1]).toMatchObject({ x: 200, y: 0 }) // the other one stayed
  })

  it('drags every selected component together', () => {
    const { container, log, last } = setup()
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, ...client(0, 0) })
    fireEvent.mouseUp(window)
    fireEvent.mouseDown(comp(container, 'R2'), { button: 0, shiftKey: true, ...client(200, 0) })
    fireEvent.mouseUp(window)
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, ...client(0, 0) })
    fireEvent.mouseMove(window, client(0, 60))
    fireEvent.mouseUp(window)
    expect(last().components.map((c) => c.y)).toEqual([60, 60])
    expect(log.commits).toBe(1)
  })

  it('treats a press that barely moves as a click, not a move', () => {
    const { container, log } = setup()
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, ...client(0, 0) })
    fireEvent.mouseMove(window, client(1, 1))
    fireEvent.mouseUp(window)
    expect(log.docs).toHaveLength(0)
    expect(log.commits).toBe(0)
  })

  it('selects what a rubber band encloses, and clears on a click in empty space', () => {
    const { canvas, log } = setup()
    fireEvent.mouseDown(canvas, { button: 0, ...client(-80, -40) })
    fireEvent.mouseMove(window, client(100, 40))
    fireEvent.mouseUp(window, client(100, 40))
    expect(log.selections.at(-1)).toEqual({ components: ['R1'], wires: [] })
    fireEvent.mouseDown(canvas, { button: 0, ...client(-80, -40) })
    fireEvent.mouseMove(window, client(400, 40))
    fireEvent.mouseUp(window, client(400, 40))
    expect(log.selections.at(-1).components).toEqual(['R1', 'R2'])
    fireEvent.mouseDown(canvas, { button: 0, ...client(0, 300) })
    fireEvent.mouseUp(window, client(0, 300))
    expect(log.selections.at(-1)).toEqual({ components: [], wires: [] })
  })
})

describe('keyboard', () => {
  function selectR1(container) {
    fireEvent.mouseDown(comp(container, 'R1'), { button: 0, ...client(0, 0) })
    fireEvent.mouseUp(window)
  }

  it('deletes the selection with its wires', () => {
    const { container, last } = setup(addWire(seeded(), t('R1', '2'), t('R2', '1')))
    selectR1(container)
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(last().components.map((c) => c.id)).toEqual(['R2'])
    expect(last().wires).toEqual([])
  })

  it('rotates with R and mirrors with F', () => {
    const { container, last } = setup()
    selectR1(container)
    fireEvent.keyDown(window, { key: 'r' })
    expect(last().components[0].rotation).toBe(90)
    fireEvent.keyDown(window, { key: 'f' })
    expect(last().components[0].mirror).toBe(true)
  })

  it('duplicates with Ctrl+D and selects the copy, and selects all with Ctrl+A', () => {
    const { container, last, log } = setup()
    selectR1(container)
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
    expect(last().components.map((c) => c.id)).toEqual(['R1', 'R2', 'R3'])
    expect(log.selections.at(-1).components).toEqual(['R3'])
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    expect(log.selections.at(-1).components).toEqual(['R1', 'R2', 'R3'])
  })

  it('copies the selection with Ctrl+C and pastes it with Ctrl+V, a little further over each time', () => {
    const { container, last, log } = setup()
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(log.docs).toHaveLength(0) // nothing copied yet
    selectR1(container)
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    expect(log.docs).toHaveLength(0) // copying changes nothing
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(last().components.map((c) => c.id)).toEqual(['R1', 'R2', 'R3'])
    expect(last().components[2]).toMatchObject({ x: 40, y: 40 })
    expect(log.selections.at(-1).components).toEqual(['R3'])
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
    expect(last().components[3]).toMatchObject({ id: 'R4', x: 80, y: 80 })
  })

  it('ignores keys typed into a text field', () => {
    const { container, log } = setup()
    selectR1(container)
    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'Delete' })
    fireEvent.keyDown(input, { key: 'r' })
    expect(log.docs).toHaveLength(0)
    input.remove()
  })

  it('ignores the keys while its page is switched away, so a hidden sheet is not edited', () => {
    const { container, log } = setup(seeded(), { active: false })
    selectR1(container)
    fireEvent.keyDown(window, { key: 'Delete' })
    fireEvent.keyDown(window, { key: 'r' })
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    expect(log.docs).toHaveLength(0)
  })

  it('does nothing for Delete or R with nothing selected', () => {
    const { log } = setup()
    fireEvent.keyDown(window, { key: 'Delete' })
    fireEvent.keyDown(window, { key: 'r' })
    expect(log.docs).toHaveLength(0)
  })
})

describe('placing from the palette', () => {
  it('places at the snapped position under the cursor and passes the orientation', () => {
    const { canvas, log } = setup(emptyDoc(), { placing: { type: 'resistor' } })
    fireEvent.mouseMove(canvas, client(93, 47))
    expect(canvas.querySelector('.sch-ghost')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'r' })
    fireEvent.keyDown(window, { key: 'f' })
    fireEvent.mouseDown(canvas, { button: 0, ...client(93, 47) })
    expect(log.placed).toEqual([{ x: 100, y: 40, rotation: 90, mirror: true }])
  })

  it('stops with Escape or a right click', () => {
    const { canvas, log } = setup(emptyDoc(), { placing: { type: 'resistor' } })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.contextMenu(canvas)
    expect(log.canceled).toBe(2)
  })

  it('shows no ghost when there is nothing to place', () => {
    const { canvas } = setup(emptyDoc())
    fireEvent.mouseMove(canvas, client(10, 10))
    expect(canvas.querySelector('.sch-ghost')).toBeNull()
  })

  it('does not select or wire while placing', () => {
    const { container, log } = setup(seeded(), { placing: { type: 'resistor' } })
    fireEvent.mouseDown(term(container, 'R1:2'), { button: 0, ...client(40, 0) })
    expect(log.placed).toHaveLength(1)
    expect(log.selections).toHaveLength(0)
  })
})

describe('view', () => {
  const transform = (canvas) => canvas.querySelector('svg > g').getAttribute('transform')

  it('zooms with the wheel around the cursor and with the buttons', () => {
    const { canvas } = setup()
    expect(transform(canvas)).toBe('translate(48 48) scale(1)')
    fireEvent.wheel(canvas, { deltaY: -200, clientX: 48, clientY: 48 })
    expect(transform(canvas)).toMatch(/translate\(48 48\) scale\(1\.3/) // the point under the cursor stays put
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(transform(canvas)).not.toMatch(/scale\(1\.3/)
  })

  it('pans with the right mouse button', () => {
    const { canvas } = setup()
    fireEvent.mouseDown(canvas, { button: 2, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 130, clientY: 90 })
    fireEvent.mouseUp(window)
    expect(transform(canvas)).toBe('translate(78 38) scale(1)')
  })

  it('fits the view back with the Fit button', () => {
    const { canvas } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    fireEvent.click(screen.getByRole('button', { name: 'Fit to window' }))
    expect(transform(canvas)).toBe('translate(48 48) scale(1)') // no size in jsdom: the plain view
  })

  it('removes its window listeners when it goes away', () => {
    const off = vi.spyOn(window, 'removeEventListener')
    const { unmount } = setup()
    unmount()
    expect(off.mock.calls.map((c) => c[0])).toContain('keydown')
    off.mockRestore()
  })
})
