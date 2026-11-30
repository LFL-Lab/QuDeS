import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState from '../state/designState.js'
import Design from './Design.jsx'

// jsdom has no layout engine; the viewer only needs the observer to exist.
globalThis.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
}

const DESIGN = {
  units: 'mm',
  bounds: [-1, -1, 1, 1],
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }],
  layers: [1],
  components: [{ name: 'Q1', id: 1, class_name: 'TransmonPocket', module: 'x', shape_count: 1, options: { pos_x: '0um' } }],
  shapes: [
    { id: 0, component: 'Q1', element: 'pad', kind: 'poly', layer: 1, chip: 'main', subtract: false, helper: false,
      polygons: [[[[0, 0], [0.1, 0], [0.1, 0.1], [0, 0]]]], lines: [] },
  ],
  ground: [],
  variables: {},
}

function mockFetch(routes) {
  return vi.fn(async (url, opts = {}) => {
    const key = `${opts.method || 'GET'} ${url}`
    const body = routes[key]
    if (body === undefined) return new Response('not mocked: ' + key, { status: 500 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Design />
    </MemoryRouter>,
  )
}

describe('Simulate page', () => {
  beforeEach(() => {
    designState.result = null
    designState.selected = null
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows the empty state with an Import button before anything is loaded', async () => {
    vi.stubGlobal('fetch', mockFetch({ 'GET /api/design/current': null }))
    renderPage()
    expect(screen.getByText('No design loaded')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Import Python file/ })).toHaveLength(2)
  })

  it('Import opens the backend file dialog, then loads the picked script', async () => {
    const fetchMock = mockFetch({
      'GET /api/design/current': null,
      'POST /api/design/pick-file': { path: 'D:\\designs\\chip.py' },
      'POST /api/design/load': { ok: true, script_path: 'D:\\designs\\chip.py', elapsed_s: 4.2, log: '', design: DESIGN },
    })
    vi.stubGlobal('fetch', fetchMock)
    renderPage()

    fireEvent.click(screen.getAllByRole('button', { name: /Import Python file/ })[0])

    await waitFor(() => expect(screen.getByText('1 components · loaded in 4.2 s')).toBeInTheDocument())
    const loadCall = fetchMock.mock.calls.find(([url]) => url === '/api/design/load')
    expect(JSON.parse(loadCall[1].body)).toEqual({ path: 'D:\\designs\\chip.py' })
    expect(screen.getByText('chip.py')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Q1/ })).toBeInTheDocument()
  })

  it('canceling the dialog loads nothing', async () => {
    const fetchMock = mockFetch({ 'GET /api/design/current': null, 'POST /api/design/pick-file': { path: null } })
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /Import Python file/ })[0])
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Import Python file/ })[0]).toBeEnabled())
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/design/load')).toBe(false)
  })

  it('shows the traceback when the script fails', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch({
        'GET /api/design/current': null,
        'POST /api/design/pick-file': { path: 'D:\\designs\\bad.py' },
        'POST /api/design/load': {
          ok: false,
          script_path: 'D:\\designs\\bad.py',
          error: 'NameError: name "foo" is not defined',
          traceback: 'Traceback (most recent call last):\n  ...',
          log: 'hello from script',
          design: null,
        },
      }),
    )
    renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: /Import Python file/ })[0])
    await waitFor(() => expect(screen.getByText('Could not load bad.py')).toBeInTheDocument())
    expect(screen.getByText(/NameError/)).toBeInTheDocument()
    expect(screen.getByText(/Traceback/)).toBeInTheDocument()
  })

  it('Close unloads the design and shows the blank page again', async () => {
    const fetchMock = mockFetch({
      'GET /api/design/current': { ok: true, script_path: 'D:\\designs\\chip.py', elapsed_s: 1, log: '', design: DESIGN },
      'POST /api/design/clear': null,
    })
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    await waitFor(() => expect(screen.getByText('chip.py')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /Close/ }))

    await waitFor(() => expect(screen.getByText('No design loaded')).toBeInTheDocument())
    expect(fetchMock.mock.calls.some(([url, o]) => url === '/api/design/clear' && o?.method === 'POST')).toBe(true)
    expect(screen.getByRole('button', { name: /Close/ })).toBeDisabled()
  })
})
