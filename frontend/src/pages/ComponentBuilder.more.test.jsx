import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ComponentBuilder from './ComponentBuilder.jsx'

// More of the Component builder page (pages/ComponentBuilder.jsx; the main flows are in ComponentBuilder.test.jsx): what
// happens around the edges of its commands.
//
// - The draft is kept in the workspace's storage; a connected browser tab that changes it replaces what is shown (a fresh
//   history), unless it is what is shown already.
// - Dimension tool: the first corner clicked is pending (clicking it again lets go), the second asks Horizontal / Vertical /
//   Length / Cancel; a dimension that cannot be added says why.
// - Delete tool: a corner, a pin, a circle (clicked at its center) or a shape goes; a side says to pick a corner or the shape.
//   The Delete / Backspace keys delete the selection: the selected corners (stopping at the first that cannot go), the
//   selected shapes, or the selected pin. Ctrl+Shift+Z redoes, as Ctrl+Y does.
// - Files: Save still saves when the list of saved components cannot be read; Save as can be canceled and refuses a name
//   that cannot be a class name; failures of Open, of opening one, of deleting one from the list or deleting the open one are
//   shown (without the HTTP status number) and nothing else changes; deleting asks first.
// - From library over unsaved changes asks first.
// - A problem in the list selects what it is on: a corner (so Delete removes it), a parameter (the Parameters tab), a pin
//   (the Pins tab).
// - Snap to grid / grid size / snap to corners change where drawn corners land.

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const DRAFT_KEY = 'qudes.builder.draft.v1'

function Probe() {
  return <p>layout page</p>
}

describe('Component builder, the edges of its commands', () => {
  let calls
  let overrides

  beforeEach(() => {
    localStorage.clear()
    calls = []
    overrides = {}
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.spyOn(window, 'prompt').mockReturnValue('span')
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace(/^\/api/, '')
      const body = opts?.body ? JSON.parse(opts.body) : null
      calls.push({ path, method: opts?.method ?? 'GET', body })
      if (overrides[path]) return overrides[path](body, opts?.method ?? 'GET')
      if (path === '/sketch/codegen') return json({ source: '# GENERATED\n' })
      if (path === '/sketch/save') return json({ name: body.definition.name, target: 'metal', definition_path: 'D:/c/x.sketch.json', module_path: 'D:/c/x.py', warnings: [] })
      if (path === '/sketch/list') return json({ directory: 'D:/c', components: [{ name: 'Old', description: '', params: 0, shapes: 0, pins: 0, modified: 1, path: 'x' }] })
      if (path === '/sketch/Old') return json({ version: 1, name: 'Old', description: '', params: [], pins: [], constraints: [], shapes: [] })
      return json({ detail: `unexpected ${path}` }, 404)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/design/builder']}>
        <Routes>
          <Route path="/design/builder" element={<ComponentBuilder />} />
          <Route path="/design" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

  // --- canvas helpers (as in ComponentBuilder.test.jsx) ---
  const wrap = () => document.querySelector('.builder-canvas')
  const camera = () => {
    const [cx, cy, scale] = wrap().dataset.cam.split(',').map(Number)
    const [w, h] = wrap().dataset.size.split(',').map(Number)
    return { cx, cy, scale, w, h }
  }
  const at = (x, y) => {
    const c = camera()
    return { clientX: (x - c.cx) * c.scale + c.w / 2, clientY: c.h / 2 - (y - c.cy) * c.scale, button: 0 }
  }
  const svg = () => screen.getByRole('img', { name: 'Component sketch' })
  const tool = (name) => fireEvent.click(within(screen.getByLabelText('Tools')).getByRole('button', { name: new RegExp(`^${name}`) }))
  const drag = (from, to) => {
    fireEvent.mouseDown(svg(), at(...from))
    fireEvent.mouseMove(window, at(...to))
    fireEvent.mouseUp(window, at(...to))
  }
  const click = (p, extra = {}) => {
    fireEvent.mouseDown(svg(), { ...at(...p), ...extra })
    fireEvent.mouseUp(window, { ...at(...p), ...extra })
  }
  const draw = (x0 = -40, y0 = -20, x1 = 40, y1 = 20) => {
    tool('Rectangle')
    drag([x0, y0], [x1, y1])
  }
  const field = (name) => screen.getByLabelText(name)
  const shapes = () => document.querySelectorAll('[data-shape]').length
  const button = (name) => screen.getByRole('button', { name })
  const status = () => screen.getByRole('status')

  // --- a chip stack's part to draw (the Design tab's Define IndiumBump / HardStop shape: ?new=<name>) ---

  it('?new=IndiumBump starts a new, unsaved component of that name, saying which shapes it needs', async () => {
    render(
      <MemoryRouter initialEntries={['/design/builder?new=IndiumBump']}>
        <Routes>
          <Route path="/design/builder" element={<ComponentBuilder />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(field('Component name')).toHaveValue('IndiumBump'))
    expect(screen.getByText(/Every indium bump of a chip stack takes this shape once it is saved/)).toHaveTextContent(/named bump.*named ubm/)
    expect(shapes()).toBe(0) // empty: the user draws it
    expect(calls.some((c) => c.path === '/sketch/IndiumBump')).toBe(false) // nothing opened: there is none yet
  })

  it('?new=HardStop names the post and the clearance; a name that cannot be a class is ignored', async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/design/builder?new=HardStop']}>
        <Routes>
          <Route path="/design/builder" element={<ComponentBuilder />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(field('Component name')).toHaveValue('HardStop'))
    expect(screen.getByText(/Every hardstop of a chip stack takes this shape/)).toHaveTextContent(/named post.*named clearance/)
    unmount()
    localStorage.clear()
    render(
      <MemoryRouter initialEntries={['/design/builder?new=1bad']}>
        <Routes>
          <Route path="/design/builder" element={<ComponentBuilder />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(field('Component name')).toHaveValue('MyComponent')
  })

  // --- drafts from another tab ---

  it('a connected tab that changes the draft replaces what is shown, with a fresh history; the same draft changes nothing', () => {
    renderPage()
    draw()
    expect(button('Undo')).toBeEnabled()
    // what this page stored itself: no change
    act(() => {
      window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: DRAFT_KEY } }))
    })
    expect(button('Undo')).toBeEnabled()
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ definition: { name: 'FromTab' }, openedName: 'FromTab', origin: null }))
    act(() => {
      window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: DRAFT_KEY } }))
    })
    expect(field('Component name')).toHaveValue('FromTab')
    expect(button('Undo')).toBeDisabled()
    expect(button('Delete this component')).toBeEnabled() // it is the saved FromTab that is open
  })

  it('an unreadable stored draft starts an empty component', () => {
    localStorage.setItem(DRAFT_KEY, '{not json')
    renderPage()
    expect(field('Component name')).toHaveValue('MyComponent')
  })

  // --- Dimension tool ---

  it('Dimension: clicking the first corner again lets go of it; Cancel closes the choice', () => {
    renderPage()
    draw()
    tool('Dimension')
    click([-40, -20])
    click([-40, -20]) // let go
    click([40, 20])
    expect(screen.queryByRole('group', { name: 'Choose the dimension' })).toBeNull() // only one corner pending
    click([-40, -20])
    const choose = screen.getByRole('group', { name: 'Choose the dimension' })
    expect(choose).toHaveTextContent('Dimension p3 → p1:')
    fireEvent.click(within(choose).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('group', { name: 'Choose the dimension' })).toBeNull()
  })

  it('Dimension: Vertical and Length make those constraints; one that cannot be added says why', () => {
    renderPage()
    draw()
    tool('Dimension')
    click([-40, 20])
    click([-40, -20])
    fireEvent.click(within(screen.getByRole('group', { name: 'Choose the dimension' })).getByRole('button', { name: 'Vertical' }))
    expect(field('Value of k5')).toHaveValue('-40') // p4 down to p1: p1 y follows
    draw(60, -20, 100, 20) // p5..p8
    tool('Dimension')
    click([100, 20])
    click([60, -20])
    fireEvent.click(within(screen.getByRole('group', { name: 'Choose the dimension' })).getByRole('button', { name: 'Length' }))
    expect(field('Value of k10')).toHaveValue('56.5685')
    expect(field('Angle of k10')).toHaveValue('-135')
    tool('Dimension')
    click([-40, -20])
    click([40, -20])
    fireEvent.click(within(screen.getByRole('group', { name: 'Choose the dimension' })).getByRole('button', { name: 'Vertical' }))
    expect(status()).toHaveTextContent('p2.y is already driven by another constraint') // the bottom side is level already
  })

  // --- deleting ---

  it('the Delete tool removes a pin; on a side it says what can be deleted; a circle goes when its center is clicked', () => {
    renderPage()
    draw()
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    fireEvent.click(button('Add pin')) // at the origin
    tool('Delete')
    click([0, 0])
    expect(screen.queryByLabelText('Pin pin1 x')).toBeNull()
    click([0, -20]) // the bottom side
    expect(status()).toHaveTextContent('Delete a corner or the whole shape')
    expect(shapes()).toBe(1)
    tool('Circle')
    drag([100, 0], [120, 0])
    tool('Delete')
    click([100, 0])
    expect(shapes()).toBe(1)
  })

  it('the Delete key removes the selected corners, or the selected pin; a corner that cannot go stops it and says why', () => {
    renderPage()
    tool('Polygon')
    for (const p of [[0, 0], [60, 0], [60, 40], [0, 40]]) click(p)
    fireEvent.keyDown(window, { key: 'Enter' })
    const corners = () => {
      fireEvent.click(button('shape1'))
      return screen.getAllByLabelText(/^p\d+ x$/).map((el) => el.getAttribute('aria-label'))
    }
    click([60, 40]) // its corner p3
    fireEvent.keyDown(window, { key: 'Backspace' })
    expect(corners()).toEqual(['p1 x', 'p2 x', 'p4 x'])
    click([0, 0])
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(status()).toHaveTextContent('needs at least 3 points')
    expect(corners()).toEqual(['p1 x', 'p2 x', 'p4 x'])
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    fireEvent.click(button('Add pin'))
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(screen.queryByLabelText('Pin pin1 x')).toBeNull()
    fireEvent.keyDown(window, { key: 'Delete' }) // nothing selected: nothing happens
    expect(button('Undo')).toBeEnabled()
  })

  it('Ctrl+Shift+Z redoes', () => {
    renderPage()
    draw()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(shapes()).toBe(0)
    fireEvent.keyDown(window, { key: 'Z', ctrlKey: true, shiftKey: true })
    expect(shapes()).toBe(1)
  })

  // --- a route taper (the Design tab's Smooth connect) ---

  it('Route taper (Pins tab): ticked, it guesses the parameters and pins by name, the rest are chosen, and Save writes them', async () => {
    const par = (name, value) => ({ name, value, unit: 'um', exposed: true })
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ definition: {
      name: 'MyTaper', description: '', target: 'metal', shapes: [], constraints: [],
      params: [par('trace_width_start', 4), par('g1', 3), par('w2', 7), par('g2', 5), par('length', 12), { name: 'hidden', value: 1, unit: 'um', exposed: false }],
      pins: [{ name: 'start', x: '0', y: '0', angle: '180', width: 'trace_width_start' }, { name: 'tip', x: 'length', y: '0', angle: '0', width: 'w2' }],
    } }))
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    const box = screen.getByRole('checkbox', { name: 'Route taper' })
    expect(box).not.toBeChecked()
    fireEvent.click(box)
    const pick = (label) => screen.getByRole('combobox', { name: `Taper: ${label}` })
    expect(pick('Trace width at the start')).toHaveValue('trace_width_start')
    expect(pick('Length')).toHaveValue('length')
    expect(pick('Pin at the start')).toHaveValue('start')
    expect(pick('Pin at the end')).toHaveValue('tip') // the other pin
    expect(pick('Gap at the start')).toHaveValue('')
    expect(within(pick('Gap at the start')).queryByRole('option', { name: 'hidden' })).toBeNull() // only exposed parameters
    expect(screen.getByText(/Choose all of these before saving \(3 still open\)/)).toBeInTheDocument()
    fireEvent.change(pick('Gap at the start'), { target: { value: 'g1' } })
    fireEvent.change(pick('Trace width at the end'), { target: { value: 'w2' } })
    fireEvent.change(pick('Gap at the end'), { target: { value: 'g2' } })
    expect(screen.queryByText(/still open/)).toBeNull()
    // a pin renamed: the taper follows it
    const rename = screen.getByLabelText('Name of pin tip')
    fireEvent.change(rename, { target: { value: 'end' } })
    fireEvent.blur(rename)
    await waitFor(() => expect(pick('Pin at the end')).toHaveValue('end'))
    fireEvent.click(button(/^Save( \*)?$/))
    await waitFor(() => expect(calls.some((c) => c.path === '/sketch/save')).toBe(true))
    expect(calls.find((c) => c.path === '/sketch/save').body.definition.taper).toEqual({
      trace_width_start: 'trace_width_start', trace_gap_start: 'g1', trace_width_end: 'w2', trace_gap_end: 'g2', length: 'length', pin_start: 'start', pin_end: 'end',
    })
    // unticked: the taper is gone
    fireEvent.click(screen.getByRole('checkbox', { name: 'Route taper' }))
    expect(screen.queryByRole('combobox', { name: 'Taper: Length' })).toBeNull()
  })

  // --- files ---

  it('Save still saves when the list of saved components cannot be read', async () => {
    overrides['/sketch/list'] = () => json({ detail: 'down' }, 500)
    renderPage()
    draw()
    fireEvent.click(button(/^Save( \*)?$/))
    expect(await screen.findByText(/it is in the Design tab/)).toBeInTheDocument()
    expect(calls.some((c) => c.path === '/sketch/save')).toBe(true)
  })

  it('Save as: canceled does nothing; a name that cannot be a class name is refused', async () => {
    renderPage()
    draw()
    window.prompt.mockReturnValueOnce(null)
    fireEvent.click(button('Save as…'))
    expect(window.prompt).toHaveBeenLastCalledWith('Name of the new component', 'MyComponent')
    window.prompt.mockReturnValueOnce('9 lives')
    fireEvent.click(button('Save as…'))
    expect(status()).toHaveTextContent('9 lives cannot be a component name: letters, digits and underscores, starting with a letter')
    window.prompt.mockReturnValueOnce('   ')
    fireEvent.click(button('Save as…'))
    expect(status()).toHaveTextContent('That cannot be a component name')
    await act(async () => {})
    expect(calls.some((c) => c.path === '/sketch/save')).toBe(false)
  })

  it('Open: a list that cannot be read, or a component that cannot be opened, says why', async () => {
    overrides['/sketch/list'] = () => json({ detail: 'the folder is gone' }, 500)
    renderPage()
    fireEvent.click(button(/Open/))
    expect(await screen.findByText('the folder is gone')).toBeInTheDocument()
    delete overrides['/sketch/list']
    overrides['/sketch/Old'] = () => json({ detail: 'Old.sketch.json is not valid' }, 422)
    fireEvent.click(button(/Open/))
    const dialog = await screen.findByRole('dialog', { name: 'Saved components' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Old' }))
    expect(await screen.findByText('Old.sketch.json is not valid')).toBeInTheDocument()
    expect(field('Component name')).toHaveValue('MyComponent')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Saved components' })).toBeNull()
  })

  it('an empty library says nothing is saved yet', async () => {
    overrides['/sketch/list'] = () => json({ directory: 'D:/c', components: [] })
    renderPage()
    fireEvent.click(button(/Open/))
    expect(await screen.findByText('Nothing saved yet.')).toBeInTheDocument()
  })

  it('deleting from the list asks first; a failure is shown; deleting the open one leaves nothing open', async () => {
    overrides['/sketch/Old'] = (body, method) => (method === 'DELETE' ? json({ detail: 'in use' }, 409) : json({ version: 1, name: 'Old', params: [], pins: [], constraints: [], shapes: [] }))
    renderPage()
    fireEvent.click(button(/Open/))
    let dialog = await screen.findByRole('dialog', { name: 'Saved components' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Old' }))
    await waitFor(() => expect(button('Delete this component')).toBeEnabled())
    fireEvent.click(button(/Open/))
    dialog = await screen.findByRole('dialog', { name: 'Saved components' })
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Old' }))
    expect(window.confirm).toHaveBeenLastCalledWith(expect.stringMatching(/^Delete the saved component Old\? Its sketch and its generated code are removed/))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Old' }))
    expect(await screen.findByText('in use')).toBeInTheDocument()
    expect(button('Delete this component')).toBeEnabled()
    overrides['/sketch/Old'] = () => json({ deleted: true })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Old' }))
    await waitFor(() => expect(button('Delete this component')).toBeDisabled())
  })

  it('Delete this component: declined does nothing; a failure is shown and the component stays open', async () => {
    renderPage()
    fireEvent.click(button(/Open/))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Saved components' })).getByRole('button', { name: 'Old' }))
    await waitFor(() => expect(button('Delete this component')).toBeEnabled())
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(button('Delete this component'))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    overrides['/sketch/Old'] = () => json({ detail: 'permission denied' }, 500)
    fireEvent.click(button('Delete this component'))
    expect(await screen.findByText('permission denied')).toBeInTheDocument()
    expect(field('Component name')).toHaveValue('Old')
  })

  it('From library over unsaved changes asks first, and keeps the drawing when the answer is no', async () => {
    overrides['/layout/library/metal'] = () => json({ components: [{ name: 'Pad', category: 'pads', params: [] }] })
    overrides['/sketch/from-library'] = () => json({ definition: { name: 'Pad', shapes: [] }, warnings: [] })
    renderPage()
    draw()
    fireEvent.click(button(/From library/))
    fireEvent.click(await screen.findByRole('button', { name: 'Pad' }))
    window.confirm.mockReturnValueOnce(false)
    fireEvent.click(button('Start from Pad'))
    await waitFor(() => expect(window.confirm).toHaveBeenLastCalledWith('Start a new component from the library? Changes since the last save are lost.'))
    expect(field('Component name')).toHaveValue('MyComponent')
    expect(shapes()).toBe(1)
  })

  // --- the problems list ---

  it('a problem selects what it is on: a corner, or the tab of a parameter or a pin', () => {
    renderPage()
    draw()
    fireEvent.change(field('p1 x'), { target: { value: 'ghost' } })
    fireEvent.blur(field('p1 x'))
    fireEvent.click(within(screen.getByRole('alert', { name: 'Problems in the sketch' })).getByRole('button', { name: 'point p1' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Pins' }))
    fireEvent.click(button('Add pin'))
    fireEvent.change(field('Pin pin1 x'), { target: { value: 'nowhere' } })
    fireEvent.blur(field('Pin pin1 x'))
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    fireEvent.click(within(screen.getByRole('alert', { name: 'Problems in the sketch' })).getByRole('button', { name: 'pin pin1' }))
    expect(screen.getByRole('tab', { name: 'Pins', selected: true })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Parameters' }))
    fireEvent.change(field('New parameter name'), { target: { value: 'bad' } })
    fireEvent.click(button('Add'))
    fireEvent.click(field('bad is an option')) // a formula, not an option
    fireEvent.change(field('Value of bad'), { target: { value: 'nope' } })
    fireEvent.blur(field('Value of bad'))
    fireEvent.click(screen.getByRole('tab', { name: 'Shape' }))
    fireEvent.click(within(screen.getByRole('alert', { name: 'Problems in the sketch' })).getByRole('button', { name: 'param bad' }))
    expect(screen.getByRole('tab', { name: 'Parameters', selected: true })).toBeInTheDocument()
  })

  // --- snapping ---

  it('without the grid, corners land where the mouse is; the grid size sets the pitch', () => {
    renderPage()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to grid' }))
    draw(-41, -21, 43, 22)
    expect(field('p1 x')).toHaveValue('-41')
    expect(field('p3 y')).toHaveValue('22')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to grid' }))
    fireEvent.change(field('Grid size'), { target: { value: '20' } })
    draw(-150, 51, -112, 89)
    const ys = ['p5 y', 'p7 y'].map((n) => Number(field(n).value))
    expect(ys).toEqual([60, 80])
    fireEvent.change(field('Grid size'), { target: { value: '0' } }) // not a pitch: 1
    expect(field('Grid size')).toHaveValue(1)
  })

  it('snap to corners can be turned off', () => {
    renderPage()
    expect(screen.getByRole('checkbox', { name: 'Snap to corners' })).toBeChecked()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Snap to corners' }))
    expect(screen.getByRole('checkbox', { name: 'Snap to corners' })).not.toBeChecked()
  })
})
