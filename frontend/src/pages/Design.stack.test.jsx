// The Simulate page with a chip stack: the Display panel lists the chips (each shown / hidden with its layers, Only shows
// one chip alone) instead of plain layer toggles, a hidden chip's metal is drawn as a faint x-ray outline that is never
// picked, and one chip of a stack loaded on its own offers to load the whole stack.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState from '../state/designState.js'
import { STACK_DESIGN } from '../test-utils/stackDesign.js'
import { installResizeObserver } from '../test-utils/viewerHarness.jsx'
import Design from './Design.jsx'

const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
const shape = (id, component, layer, chip, poly) => ({
  id, component, element: 'pad', kind: 'poly', layer, chip, subtract: false, helper: false, polygons: [poly], lines: [],
})
const STACK = {
  ...STACK_DESIGN,
  bounds: [-1, -1, 1, 1],
  components: [
    { name: 'Q1', id: 1, class_name: 'X', module: 'x', shape_count: 1, options: {}, chip: 'chip1' },
    { name: 'R1', id: 2, class_name: 'X', module: 'x', shape_count: 1, options: {}, chip: 'chip2' },
  ],
  shapes: [shape(0, 'Q1', 1, 'chip1', sq(0.1, -0.1, 0.3, 0.1)), shape(1, 'R1', 1001, 'chip2', sq(-0.1, -0.1, 0.1, 0.1))],
  ground: [],
  variables: {},
}

function mockFetch(routes) {
  return vi.fn(async (url, opts = {}) => {
    const body = routes[`${opts.method || 'GET'} ${url}`]
    if (body === undefined) return new Response('not mocked', { status: 500 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

const renderPage = () => render(<MemoryRouter><Design /></MemoryRouter>)
const chips = () => screen.getByLabelText('Chips')

describe('Simulate page with a chip stack', () => {
  beforeEach(() => {
    designState.result = { ok: true, script_path: 'D:\\d\\flip.py', loaded_at: 1, design: STACK }
    designState.visibility = { ...designState.visibility, hiddenLayers: [] }
    localStorage.clear()
    installResizeObserver() // the viewer draws its <svg> once it has a size
  })
  afterEach(() => vi.unstubAllGlobals())

  it('lists each chip with how it faces instead of the plain layer toggles', () => {
    vi.stubGlobal('fetch', mockFetch({ 'GET /api/design/states': [] }))
    renderPage()
    expect(within(chips()).getByLabelText('Level 1 · face up')).toBeChecked()
    expect(within(chips()).getByLabelText('Level 2 · readout · face down')).toBeChecked()
    expect(screen.queryByLabelText('Layer 1001')).toBeNull()
  })

  it('Only shows one chip alone, the other drawn as an x-ray outline that is never picked', async () => {
    vi.stubGlobal('fetch', mockFetch({ 'GET /api/design/states': [] }))
    const { container } = renderPage()
    expect(container.querySelector('.layer-xray')).toBeNull()
    fireEvent.click(within(chips()).getAllByRole('button', { name: 'Only' })[0])
    await waitFor(() => expect(within(chips()).getByLabelText('Level 2 · readout · face down')).not.toBeChecked())
    expect(within(chips()).getByLabelText('Level 1 · face up')).toBeChecked()
    const xray = container.querySelector('.layer-xray')
    expect([...xray.querySelectorAll('path')].map((p) => p.dataset.comp)).toEqual(['R1'])
    expect([...container.querySelectorAll('.layer-metal path')].map((p) => p.dataset.comp)).toEqual(['Q1'])
    expect(screen.getByText('Hidden chips show as an x-ray outline.')).toBeInTheDocument()
    // ticking the chip again shows it and ends its x-ray
    fireEvent.click(within(chips()).getByLabelText('Level 2 · readout · face down'))
    await waitFor(() => expect(container.querySelector('.layer-xray')).toBeNull())
  })

  it('offers the whole stack when one chip of it is loaded on its own', async () => {
    const one = {
      ...STACK_DESIGN, layers: [1], components: [], shapes: [], ground: [], bounds: [-1, -1, 1, 1],
      stack: { active: 'chip2', stack_script: 'D:\\d\\flip.py', chips: [{ id: 'chip1', label: 'Level 1' }, { id: 'chip2', label: 'Level 2 · readout' }] },
    }
    designState.result = { ok: true, script_path: 'D:\\d\\flip_chip2.py', loaded_at: 2, design: one }
    const fetchMock = mockFetch({
      'GET /api/design/states': [],
      'POST /api/design/load': { ok: true, script_path: 'D:\\d\\flip.py', loaded_at: 3, design: STACK },
    })
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    expect(screen.getByText(/This is Level 2 · readout of a 2-chip\s+stack, loaded on its own\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load the whole stack' }))
    await waitFor(() => expect(screen.getByLabelText('Chips')).toBeInTheDocument())
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/design/load')
    expect(JSON.parse(call[1].body).path).toBe('D:\\d\\flip.py')
    expect(screen.queryByRole('button', { name: 'Load the whole stack' })).toBeNull()
  })
})
