import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'

// The Design tab's "From targets" button (SQuADDS). The dialog itself is SquaddsDialog.test.jsx; here it is a stand-in
// and the backend is faked at fetch level, as in Layout.more.test.jsx.
//
// What is specified here:
//   - From targets opens the dialog with the current design, the selected component (id and component) and the chip;
//   - what the dialog makes replaces the design, the first new (or changed) component is selected and the dialog's
//     notes (the junction inductance, the route length) are shown in the banner;
//   - /design?squadds=1&<target>=<value> (the Schematic tab's "Find a layout (SQuADDS)") opens the dialog with those
//     targets, once.

const TOOLS = { metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null } }
const LIBRARY = { components: [{ name: 'TransmonCross', category: 'Qubits', doc: '', params: [] }], route_params: [] }

const seed = (doc) => localStorage.setItem('qudes.layout.doc.v1', JSON.stringify(doc))
const stored = () => JSON.parse(localStorage.getItem('qudes.layout.doc.v1'))
const inst = (id, component = 'TransmonCross') => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const sq = vi.hoisted(() => ({ props: null }))
vi.mock('../components/SquaddsDialog.jsx', async (importActual) => ({
  ...(await importActual()),
  default: (p) => {
    sq.props = p
    return p.open ? <div role="dialog" aria-label="Design from targets (SQuADDS)" /> : null
  },
}))

beforeEach(() => {
  localStorage.clear()
  designState.result = null
  sq.props = null
  globalThis.fetch = vi.fn(async (url, opts) => {
    const path = String(url).replace(/^\/api/, '')
    const body = opts?.body ? JSON.parse(opts.body) : null
    if (path.startsWith('/layout/tools')) return json(TOOLS)
    if (path.startsWith('/layout/library/')) return json({ ...LIBRARY, tool: 'metal' })
    if (path === '/layout/build') {
      const instances = Object.fromEntries(body.doc.instances.map((i) => [i.id, { x: 0, y: 0, rotation: 0, mirror: false, placed_by: null, ports: [] }]))
      return json({ ok: true, design: { bounds: [-1, -1, 1, 1], chips: [], ground: [], shapes: [], components: [] }, instances, errors: {}, connections: [], script: '' })
    }
    if (path === '/layout/sensitivity') return json({ instance: body.instance, seconds: 0, partial: false, note: null, params: [] })
    return json({ detail: `unexpected ${path}` }, 404)
  })
})
afterEach(() => vi.restoreAllMocks())

function renderPage(entry = '/design') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/design" element={<Layout />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('From targets (SQuADDS)', () => {
  it('opens the dialog with the design and the selected component', async () => {
    seed({ tool: 'metal', name: 'chip', chip: { size_x: 5, size_y: 3 }, instances: [inst('Xmon')], connections: [] })
    renderPage()
    await screen.findByRole('button', { name: /^\s*TransmonCross$/ }, { timeout: 5000 })
    fireEvent.click(within(screen.getByRole('region', { name: 'Components in the design' })).getByRole('button', { name: /^Xmon/ }))
    fireEvent.click(screen.getByRole('button', { name: /From targets/ }))
    expect(screen.getByRole('dialog', { name: 'Design from targets (SQuADDS)' })).toBeInTheDocument()
    expect(sq.props.doc.instances.map((i) => i.id)).toEqual(['Xmon'])
    expect(sq.props.selected).toEqual({ id: 'Xmon', component: 'TransmonCross' })
    expect(sq.props.chip).toBeNull()
  })

  it('takes the design the dialog makes, selects what it added and shows its notes', async () => {
    seed({ tool: 'gdsfactory', name: 'chip', chip: { size_x: 5, size_y: 3 }, instances: [], connections: [] })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /From targets/ }))
    const next = { tool: 'metal', name: 'chip', chip: { size_x: 5, size_y: 3 }, connections: [], instances: [inst('Q1'), inst('CLT1', 'CoupledLineTee')] }
    act(() => sq.props.onDone(next, ['The junction this design needs: L_j = 10 nH.'], ['Q1', 'CLT1']))
    expect(screen.queryByRole('dialog', { name: 'Design from targets (SQuADDS)' })).toBeNull()
    expect(stored().tool).toBe('metal')
    expect(stored().instances.map((i) => i.id)).toEqual(['Q1', 'CLT1'])
    expect(await screen.findByText(/SQuADDS: The junction this design needs: L_j = 10 nH./)).toBeInTheDocument()
    const list = screen.getByRole('region', { name: 'Components in the design' })
    expect(within(list).getByRole('button', { name: /^Q1/ })).toHaveClass('active')
  })

  it('opens with the targets of a link from the Schematic tab', async () => {
    seed({ tool: 'metal', name: 'chip', chip: { size_x: 5, size_y: 3 }, instances: [], connections: [] })
    renderPage('/design?squadds=1&qubit_frequency_GHz=5.5&anharmonicity_MHz=-300')
    expect(await screen.findByRole('dialog', { name: 'Design from targets (SQuADDS)' })).toBeInTheDocument()
    expect(sq.props.initialTargets).toEqual({ qubit_frequency_GHz: 5.5, anharmonicity_MHz: -300 })
    act(() => sq.props.onClose())
    expect(screen.queryByRole('dialog', { name: 'Design from targets (SQuADDS)' })).toBeNull()
  })
})
