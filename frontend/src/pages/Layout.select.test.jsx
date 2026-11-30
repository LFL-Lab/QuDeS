import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'

// Design tab selection: Ctrl / Shift-click adds a component or a route to the selection, the Select tool (or Ctrl held) draws a box,
// and the selection is dragged, moved by typed amounts and rotated together. utils/groupEdit.test.js has the rules of what moves;
// this is the page. The backend is faked at fetch level: every component is a 0.5 mm square where the document puts it.

const TOOLS = { metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null } }
const LIBRARY = {
  tool: 'metal',
  components: [{ name: 'box', category: 'Shapes', doc: '', params: [] }],
  route_params: [
    { name: 'style', type: 'choice', choices: ['path', 'meander'], default: 'path', label: 'Route style' },
    { name: 'slanted', type: 'boolean', default: false, label: 'Slanted line' },
  ],
}

// the right column's tabs: Components, Connections, Ground & checks, Chip stack
const showTab = (label) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${label}`) }))
const inst = (id, x, y, extra = {}) => ({ id, component: 'box', params: {}, x, y, rotation: 0, mirror: false, ...extra })
const baseDoc = (extra = {}) => ({
  tool: 'metal', name: 'sel', chip: { size_x: 6, size_y: 4 },
  instances: [inst('A', -1.5, 0), inst('B', 0, 0), inst('C', 1.5, 0)],
  connections: [],
  ...extra,
})
const withRoute = () => baseDoc({
  connections: [{ id: 'r1', kind: 'route', a: { instance: 'A', port: 'o' }, b: { instance: 'B', port: 'o' }, params: { anchors: [[-0.75, 0.5], [-0.25, 0.5]] } }],
})

const square = (x, y) => [[[[x - 0.25, y - 0.25], [x + 0.25, y - 0.25], [x + 0.25, y + 0.25], [x - 0.25, y + 0.25], [x - 0.25, y - 0.25]]]]

function built(doc) {
  const instances = {}
  const shapes = []
  for (const i of doc.instances) {
    instances[i.id] = { x: i.x, y: i.y, rotation: i.rotation, mirror: false, placed_by: null, ports: [{ name: 'o', x: i.x, y: i.y, angle: 0, width: 0.01 }] }
    shapes.push({ id: i.id, component: i.id, element: 'a', subtract: false, helper: false, polygons: square(i.x, i.y) })
  }
  for (const c of doc.connections.filter((x) => x.kind === 'route')) {
    const a = doc.instances.find((i) => i.id === c.a.instance)
    const b = doc.instances.find((i) => i.id === c.b.instance)
    shapes.push({ id: `${c.id}r`, component: `${c.id}_route`, element: 'a', subtract: false, helper: false, polygons: [[[[a.x, a.y + 0.45], [b.x, b.y + 0.45], [b.x, b.y + 0.5], [a.x, a.y + 0.5], [a.x, a.y + 0.45]]]] })
  }
  return {
    ok: true,
    design: { bounds: [-3, -2, 3, 2], chips: [{ name: 'main', bounds: [-3, -2, 3, 2] }], ground: [], shapes, components: doc.instances.map((i) => ({ name: i.id })) },
    instances, errors: {}, connections: doc.connections.map((c) => ({ id: c.id, kind: c.kind, ok: true, error: null })), script: '',
  }
}

describe('Design page: selecting several components and routes', () => {
  let calls
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  beforeEach(() => {
    localStorage.clear()
    designState.result = null
    calls = []
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace(/^\/api/, '')
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ path, body })
      if (path.startsWith('/layout/tools')) return json(TOOLS)
      if (path.startsWith('/layout/library/')) return json(LIBRARY)
      if (path === '/layout/build') return json(built(body.doc))
      if (path === '/layout/sensitivity') return json({ instance: body.instance, seconds: 0, partial: false, note: null, params: [] })
      return json({ detail: `unexpected ${path}` }, 404)
    })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const seed = (doc) => localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(doc))
  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/design']}>
        <Routes>
          <Route path="/design" element={<Layout />} />
        </Routes>
      </MemoryRouter>,
    )
  const lastBuild = () => calls.filter((c) => c.path === '/layout/build').at(-1).body.doc
  const pose = (id) => {
    const i = lastBuild().instances.find((x) => x.id === id)
    return [i.x, i.y, i.rotation]
  }
  const part = (name) => document.querySelector(`[data-component="${name}"]`)
  const ready = async () => {
    await waitFor(() => expect(part('A')).not.toBeNull(), { timeout: 4000 })
    const wrap = document.querySelector('.layout-canvas')
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    wrap.getBoundingClientRect = () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 })
  }
  const at = (x, y) => {
    const wrap = document.querySelector('.layout-canvas')
    const [cx, cy, scale] = wrap.dataset.cam.split(',').map(Number)
    const [w, h] = wrap.dataset.size.split(',').map(Number)
    return { clientX: (x - cx) * scale + w / 2, clientY: h / 2 - (y - cy) * scale, button: 0 }
  }
  const press = (name, mods = {}) => {
    fireEvent.mouseDown(part(name), { button: 0, clientX: 50, clientY: 50, ...mods })
    fireEvent.mouseUp(window)
  }
  const box = (x0, y0, x1, y1, mods = {}) => {
    const svg = document.querySelector('.layout-canvas svg')
    fireEvent.mouseDown(svg, { ...at(x0, y0), ...mods })
    fireEvent.mouseMove(window, at(x1, y1))
    fireEvent.mouseUp(window, at(x1, y1))
  }
  const panel = () => screen.queryByRole('region', { name: 'Selection' })

  it('Ctrl-click adds components to the selection and takes them out again', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    expect(panel()).toBeNull()
    press('A')
    press('B', { ctrlKey: true })
    expect(within(panel()).getByText('2 components')).toBeInTheDocument()
    expect(part('A')).toHaveClass('selected')
    expect(part('B')).toHaveClass('selected')
    expect(part('C')).not.toHaveClass('selected')
    press('C', { shiftKey: true }) // Shift works too
    expect(within(panel()).getByText('3 components')).toBeInTheDocument()
    press('B', { ctrlKey: true })
    expect(within(panel()).getByText('2 components')).toBeInTheDocument()
    press('A', { ctrlKey: true }) // down to one: back to the ordinary selection, with its properties
    expect(panel()).toBeNull()
    expect(screen.getByRole('region', { name: 'Properties of C' })).toBeInTheDocument()
  })

  it('a click on one of the selected components, or on the background, ends the multiple selection', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    press('A')
    press('B', { ctrlKey: true })
    fireEvent.click(within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /C/ }))
    await waitFor(() => expect(panel()).toBeNull())
    press('A')
    press('B', { ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(panel()).toBeNull())
  })

  it('the Select tool draws a box: what it touches is selected, routes included', async () => {
    seed(withRoute())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    box(-2.2, -0.9, 0.4, 1) // A, B and the route between them
    expect(within(panel()).getByText('2 components and 1 route')).toBeInTheDocument()
    expect(part('r1_route')).toHaveClass('selected')
    expect(part('C')).not.toHaveClass('selected')
  })

  it('Ctrl held draws a box without the tool, and adds to what is selected', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    press('A')
    box(1, -0.9, 2.2, 0.9, { ctrlKey: true }) // C
    expect(within(panel()).getByText('2 components')).toBeInTheDocument()
    expect(part('A')).toHaveClass('selected')
    expect(part('C')).toHaveClass('selected')
  })

  it('a box that touches nothing, or a click on the background, clears the selection', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    box(-2.2, -0.9, 2.2, 0.9)
    expect(within(panel()).getByText('3 components')).toBeInTheDocument()
    box(-2.8, 1.4, -2.5, 1.7)
    expect(panel()).toBeNull()
  })

  it('dragging one of the selected components moves them all, and the routes between them', async () => {
    seed(withRoute())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    box(-2.2, -0.9, 0.4, 1)
    const scale = Number(document.querySelector('.layout-canvas').dataset.cam.split(',')[2])
    fireEvent.mouseDown(part('A'), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 100 + 0.5 * scale, clientY: 100 - 0.25 * scale })
    expect(part('B').getAttribute('transform')).toMatch(/^translate\(/) // the others follow while it is dragged
    expect(part('r1_route').getAttribute('transform')).toMatch(/^translate\(/)
    expect(part('C').getAttribute('transform')).toBeNull()
    fireEvent.mouseUp(window)
    await waitFor(() => expect(pose('A')[0]).toBeCloseTo(-1.0, 3))
    expect(pose('A')[1]).toBeCloseTo(0.25, 3)
    expect(pose('B')[0]).toBeCloseTo(0.5, 3)
    expect(pose('C')).toEqual([1.5, 0, 0]) // not selected
    expect(lastBuild().connections[0].params.anchors).toEqual([[-0.25, 0.75], [0.25, 0.75]]) // the waypoints went too
  })

  it('moves the selection by typed amounts', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    press('A')
    press('B', { ctrlKey: true })
    fireEvent.change(screen.getByRole('textbox', { name: 'Move by dx (mm)' }), { target: { value: '0.5' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Move by dy (mm)' }), { target: { value: '-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(pose('A')).toEqual([-1, -1, 0]))
    expect(pose('B')).toEqual([0.5, -1, 0])
  })

  it('rotates the selection 90 degrees about its middle, with the button and with R', async () => {
    seed(withRoute())
    renderPage()
    await ready()
    press('A')
    press('B', { ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Rotate selection 90° counter-clockwise' }))
    // A (-1.5, 0) and B (0, 0) turn about (-0.75, 0)
    await waitFor(() => expect(pose('A')).toEqual([-0.75, -0.75, 90]))
    expect(pose('B')).toEqual([-0.75, 0.75, 90])
    expect(pose('C')).toEqual([1.5, 0, 0])
    expect(lastBuild().connections[0].params.anchors).toEqual([[-1.25, 0], [-1.25, 0.5]]) // the waypoints turned with them
    fireEvent.keyDown(window, { key: 'R', shiftKey: true }) // and back, clockwise
    await waitFor(() => expect(pose('A')).toEqual([-1.5, 0, 0]))
    expect(pose('B')).toEqual([0, 0, 0])
  })

  it('R turns a single selected component about its own origin; Shift+R turns it back', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    press('A')
    fireEvent.keyDown(window, { key: 'r' })
    await waitFor(() => expect(pose('A')).toEqual([-1.5, 0, 90]))
    expect(pose('B')).toEqual([0, 0, 0])
    fireEvent.keyDown(window, { key: 'R', shiftKey: true })
    await waitFor(() => expect(pose('A')).toEqual([-1.5, 0, 0]))
  })

  it('Qiskit Metal can be turned by any angle', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    press('A')
    press('B', { ctrlKey: true })
    fireEvent.change(screen.getByRole('textbox', { name: 'Rotate by (degrees)' }), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }))
    await waitFor(() => expect(pose('A')[2]).toBe(30))
    expect(pose('B')[2]).toBe(30)
  })

  it('a locked component stays where it is, and says so', async () => {
    seed(baseDoc({ instances: [inst('A', -1.5, 0, { locked: true }), inst('B', 0, 0), inst('C', 1.5, 0)] }))
    renderPage()
    await ready()
    press('A')
    press('B', { ctrlKey: true })
    fireEvent.change(screen.getByRole('textbox', { name: 'Move by dx (mm)' }), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(pose('B')).toEqual([1, 0, 0]))
    expect(pose('A')).toEqual([-1.5, 0, 0])
    expect(screen.getByText(/A stayed: it is locked/)).toBeInTheDocument()
  })

  it('removes the selection, components and routes, after asking', async () => {
    seed(withRoute())
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    box(-2.2, -0.9, 0.4, 1)
    fireEvent.click(screen.getByRole('button', { name: /Remove selection/ }))
    expect(window.confirm).toHaveBeenCalledWith('Remove 2 components and 1 route?')
    await waitFor(() => expect(lastBuild().instances.map((i) => i.id)).toEqual(['C']))
    expect(lastBuild().connections).toEqual([])
    expect(panel()).toBeNull()
  })

  describe('Smart measure on a selection', () => {
    it('sets a length by moving the whole selection', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      press('A')
      press('B', { ctrlKey: true }) // A and B are selected; C is not
      fireEvent.click(screen.getByRole('button', { name: 'Smart measure' }))
      const click = (x, y) => {
        fireEvent.mouseDown(document.querySelector('.layout-canvas svg'), at(x, y))
        fireEvent.mouseUp(window, at(x, y))
      }
      click(-1.25, 0) // the right edge of A
      click(1.25, 0) // the left edge of C: 2.5 mm
      fireEvent.doubleClick(document.querySelector('[data-ruler-label="0"]'))
      expect(screen.getByRole('textbox', { name: 'Length' })).toHaveValue('2500')
      fireEvent.click(screen.getByRole('radio', { name: 'The whole selection (2 parts)' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '2000' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(pose('A')).toEqual([-1, 0, 0])) // both moved 0.5 towards C
      expect(pose('B')).toEqual([0.5, 0, 0])
      expect(pose('C')).toEqual([1.5, 0, 0])
      expect(within(panel()).getByText('2 components')).toBeInTheDocument() // the selection is still there
    })
  })

  describe('duplicating the selection', () => {
    const ids = () => lastBuild().instances.map((i) => i.id)

    it('the Duplicate selection button copies the components and the route between them, and selects the copies', async () => {
      seed(withRoute())
      renderPage()
      await ready()
      press('A')
      press('B', { ctrlKey: true })
      fireEvent.click(screen.getByRole('button', { name: /Duplicate selection/ }))
      await waitFor(() => expect(ids()).toHaveLength(5))
      const copies = lastBuild().instances.slice(3)
      expect(copies.map((i) => [i.x, i.y])).toEqual([[-1.2, -0.3], [0.3, -0.3]]) // a little to the side
      expect(lastBuild().connections).toHaveLength(2)
      expect(lastBuild().connections[1].params.anchors).toEqual([[-0.45, 0.2], [0.05, 0.2]])
      expect(within(panel()).getByText('2 components and 1 route')).toBeInTheDocument() // the copies are what is selected now
      expect(part(copies[0].id)).toHaveClass('selected')
      expect(part('A')).not.toHaveClass('selected')
    })

    it('Ctrl+D duplicates a selection, and a single component too', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      press('A')
      press('C', { ctrlKey: true })
      fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
      await waitFor(() => expect(ids()).toHaveLength(5))
      press('B')
      fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
      await waitFor(() => expect(ids()).toHaveLength(6))
    })

    it('Ctrl+C then Ctrl+V pastes the selection again and again, each one further on', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      press('A')
      press('B', { ctrlKey: true })
      fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
      fireEvent.keyDown(window, { key: 'v', ctrlKey: true })
      await waitFor(() => expect(ids()).toHaveLength(5))
      fireEvent.keyDown(window, { key: 'v', ctrlKey: true }) // the copies are selected now; what was copied is still A and B
      await waitFor(() => expect(ids()).toHaveLength(7))
      const [first, second] = [lastBuild().instances[3], lastBuild().instances[5]]
      expect([first.x, first.y]).toEqual([-1.2, -0.3])
      expect([second.x, second.y]).toEqual([-0.9, -0.6])
    })

    it('does nothing with nothing selected', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
      await new Promise((r) => setTimeout(r, 400))
      expect(ids()).toHaveLength(3)
    })
  })

  describe('the editing controls of a route', () => {
    const controls = () => document.querySelector('.lc-route-edit')
    const pickRoute = () => {
      fireEvent.mouseDown(part('r1_route'), { button: 0 })
      fireEvent.mouseUp(window)
    }

    it('are there only while the route is the selection: another component, the empty canvas or Esc takes them away', async () => {
      seed(withRoute())
      renderPage()
      await ready()
      expect(controls()).toBeNull()
      pickRoute()
      await waitFor(() => expect(controls()).not.toBeNull())
      press('C') // a component is the selection now
      await waitFor(() => expect(controls()).toBeNull())
      pickRoute()
      await waitFor(() => expect(controls()).not.toBeNull())
      fireEvent.mouseDown(document.querySelector('.layout-canvas svg'), { ...at(2.5, 1.5) }) // the empty canvas
      fireEvent.mouseUp(window)
      await waitFor(() => expect(controls()).toBeNull())
      pickRoute()
      await waitFor(() => expect(controls()).not.toBeNull())
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(controls()).toBeNull())
    })

    it('a component picked in the list takes them away too, and the route can be picked again', async () => {
      seed(withRoute())
      renderPage()
      await ready()
      pickRoute()
      await waitFor(() => expect(controls()).not.toBeNull())
      showTab('Components')
      fireEvent.click(within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /C/ }))
      await waitFor(() => expect(controls()).toBeNull())
      showTab('Connections')
      fireEvent.click(screen.getByRole('button', { name: 'Edit path of r1' }))
      await waitFor(() => expect(controls()).not.toBeNull())
      expect(screen.queryByRole('region', { name: 'Properties of C' })).toBeNull() // the route is the selection, not the component as well
    })
  })

  describe('the etch bias', () => {
    it('is set in the header, one number for the chip, and sent with the build', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      const box = screen.getByRole('textbox', { name: 'Etch bias (µm)' })
      expect(box).toHaveValue('')
      fireEvent.change(box, { target: { value: '0.' } })
      expect(box).toHaveValue('0.') // what is typed on the way is kept
      fireEvent.change(box, { target: { value: '0.3' } })
      await waitFor(() => expect(lastBuild().etch_bias).toBe(0.3))
      fireEvent.change(box, { target: { value: '' } })
      await waitFor(() => expect(lastBuild().etch_bias).toBeUndefined())
    })

    it('is shown again when the design is opened, and is kept with it', async () => {
      seed({ ...baseDoc(), etch_bias: 0.5 })
      renderPage()
      await ready()
      expect(screen.getByRole('textbox', { name: 'Etch bias (µm)' })).toHaveValue('0.5')
      expect(JSON.parse(localStorage.getItem('qudes.layout.doc.v1')).etch_bias).toBe(0.5)
    })
  })

  describe('slanted lines', () => {
    it('a path route can be made a slanted line with its True / False box, a meander has none', async () => {
      seed(withRoute())
      renderPage()
      await ready()
      showTab('Connections')
      const head = await screen.findByRole('button', { name: 'Connection A.o to B.o' })
      if (head.getAttribute('aria-expanded') !== 'true') fireEvent.click(head) // (a route alone in the design opens by itself)
      const box = await screen.findByRole('combobox', { name: 'Slanted line' }) // a flag: True / False
      fireEvent.change(box, { target: { value: 'True' } })
      await waitFor(() => expect(lastBuild().connections[0].params.slanted).toBe(true))
      fireEvent.change(screen.getByLabelText('Route style'), { target: { value: 'meander' } })
      await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Slanted line' })).toBeNull())
    })
  })

  describe('the Delete key', () => {
    it('removes the selected component, and Backspace does too', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      press('B')
      fireEvent.keyDown(window, { key: 'Delete' })
      await waitFor(() => expect(lastBuild().instances.map((i) => i.id)).toEqual(['A', 'C']))
      press('C')
      fireEvent.keyDown(window, { key: 'Backspace' })
      await waitFor(() => expect(lastBuild().instances.map((i) => i.id)).toEqual(['A']))
    })

    it('removes the selected route', async () => {
      seed(withRoute())
      renderPage()
      await ready()
      fireEvent.mouseDown(part('r1_route'), { button: 0 })
      fireEvent.mouseUp(window)
      fireEvent.keyDown(window, { key: 'Delete' })
      await waitFor(() => expect(lastBuild().connections).toEqual([]))
      expect(lastBuild().instances).toHaveLength(3) // the components stay
    })

    it('removes a whole multiple selection after asking', async () => {
      seed(withRoute())
      renderPage()
      await ready()
      press('A')
      press('B', { ctrlKey: true })
      fireEvent.keyDown(window, { key: 'Delete' })
      expect(window.confirm).toHaveBeenCalledWith('Remove 2 components?')
      await waitFor(() => expect(lastBuild().instances.map((i) => i.id)).toEqual(['C']))
    })

    it('does nothing while a value is typed, or when nothing is selected', async () => {
      seed(baseDoc())
      renderPage()
      await ready()
      fireEvent.keyDown(window, { key: 'Delete' })
      press('A')
      const name = await screen.findByDisplayValue('A')
      fireEvent.keyDown(name, { key: 'Backspace' })
      await new Promise((r) => setTimeout(r, 500))
      expect(lastBuild().instances).toHaveLength(3)
    })
  })

  it('S switches the Select tool on', async () => {
    seed(baseDoc())
    renderPage()
    await ready()
    fireEvent.keyDown(window, { key: 's' })
    expect(screen.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'false')
  })
})
