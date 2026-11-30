import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Results from './Results.jsx'
import { colorize, colormap } from '../components/results/PalaceResults.jsx'

// Results page, Palace side: Ansys | Palace switch (remembered); a Palace job's folder opens to its summary (modes), and
// the Mesh / Fields tabs read the views the runner wrote.
const DIR = 'D:/p/chip_palace/results'
const SUMMARY = {
  dir: DIR, kind: 'eigenmode', name: 'chip', mesh: true, fields: true,
  results: {
    kind: 'eigenmode',
    modes: [{ index: 1, f_ghz: 7.7648, q: 1.2e7 }, { index: 2, f_ghz: 30.1, q: 2e7 }],
    participation: { jj_J: [0.98, 0.01] },
    epr: { anharmonicity_mhz: [-210.5, -0.01] },
  },
}
const FIELDS = {
  problem: 'eigenmode', cycles: [{ index: 0, label: 'mode 1' }, { index: 1, label: 'mode 2' }], volume: ['E', 'U_e'],
  boundary: ['E', 'J_s'], indicator: true, labels: { E: '|E|', U_e: 'electric energy density', J_s: '|J_s| (surface current)' },
  boundary_groups: [{ name: 'conductor_Q', attribute: 1, faces: 10 }, { name: 'wall_xmin', attribute: 6, faces: 4 },
    { name: 'vacuum___None', attribute: 7, faces: 6 }, { name: 'substrate___None', attribute: 8, faces: 6 }],
  bounds: [[-500, -500, -200], [500, 500, 100]], ranges: { E: [1e-6, 100], J_s: [0, 1], indicator: [0, 0.3] },
  volume_groups: [{ name: 'substrate', attribute: 6 }],
}
const B64 = (arr) => btoa(String.fromCharCode(...new Uint8Array(new Float32Array(arr).buffer)))
const B64U = (arr) => btoa(String.fromCharCode(...new Uint8Array(new Uint32Array(arr).buffer)))

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('Results page - Palace', () => {
  let calls
  beforeEach(() => {
    localStorage.clear()
    HTMLCanvasElement.prototype.getContext = () => null
    calls = []
    globalThis.fetch = vi.fn(async (url) => {
      const u = String(url)
      calls.push(u)
      if (u.includes('/results/jobs/current')) return reply(null)
      if (u.includes('/palace/results/fields/info')) return reply(FIELDS)
      if (u.includes('/palace/results/fields/surface'))
        return reply({ groups: { conductor_Q: { positions: B64([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: B64U([0, 1, 2]), values: B64([1, 2, 3]), faces: 1 } } })
      if (u.includes('/palace/results/fields/section')) return reply({ triangles: B64([]), lines: B64([]), values: B64([]), cells: 0 })
      if (u.includes('/palace/results?')) return reply(SUMMARY)
      return reply({ detail: 'unexpected ' + u }, 500)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('switches to Palace, opens a job and shows its modes', async () => {
    render(<Results />)
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    expect(localStorage.getItem('qudes.results.engine')).toBe('palace')
    fireEvent.change(screen.getByLabelText('Palace results folder'), { target: { value: DIR } })
    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    expect(await screen.findByText('7.764800')).toBeInTheDocument()
    expect(calls.some((u) => u.includes('/api/palace/results?path=D%3A%2Fp%2Fchip_palace%2Fresults'))).toBe(true)
  })

  it('the Fields tab lists the saved fields and the quantities, walls off at first', async () => {
    localStorage.setItem('qudes.results.engine', 'palace')
    localStorage.setItem('qudes.results.palacePath', DIR)
    render(<Results />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Fields' }))
    const field = await screen.findByLabelText('Saved field')
    expect(within(field).getAllByRole('option').map((o) => o.textContent)).toEqual(['mode 1', 'mode 2'])
    const q = screen.getByLabelText('Quantity')
    expect(within(q).getAllByRole('option').map((o) => o.value)).toEqual(['E', 'U_e', 'J_s', 'indicator'])
    expect(screen.getByRole('checkbox', { name: /conductor_Q/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /wall_xmin/ })).not.toBeChecked()
    // the outer box's vacuum and substrate faces would hide the inside: off at first too
    expect(screen.getByRole('checkbox', { name: /vacuum___None/ })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /substrate___None/ })).not.toBeChecked()
    await vi.waitFor(() => expect(calls.some((u) => u.includes('/fields/surface') && u.includes('groups=conductor_Q'))).toBe(true))
  })

  async function openJob(summary) {
    globalThis.fetch.mockImplementation(async (url) => {
      const u = String(url)
      calls.push(u)
      if (u.includes('/results/jobs/current')) return reply(null)
      if (u.includes('/palace/results?')) return reply(summary)
      return reply({ detail: 'not in this test' }, 404)
    })
    localStorage.setItem('qudes.results.engine', 'palace')
    localStorage.setItem('qudes.results.palacePath', DIR)
    render(<Results />)
    await screen.findByRole('tab', { name: 'Summary' })
  }

  it('a Mode analysis run shows its modes: effective index, propagation constant and line impedance', async () => {
    await openJob({
      dir: DIR, kind: 'mode', name: 'chip', mesh: false, fields: false,
      results: {
        kind: 'mode', freq_ghz: 6,
        modes: [{ index: 1, kn_re_per_m: 314.2, kn_im_per_m: 0.0012, n_eff_re: 2.5012, n_eff_im: 1e-7, error_backward: 1e-12,
          error_absolute: 1e-11, impedance: { R1: { Z_PV: 49.87, L_PV: 4.15e-7, C_PV: 1.67e-10 } } }],
        units: { kn: '1/m', Z_PV: 'Ohm', L_PV: 'H/m', C_PV: 'F/m' },
      },
    })
    expect(screen.getByText('2.501200')).toBeInTheDocument() // Re n_eff
    expect(screen.getByText('314.2')).toBeInTheDocument() // beta
    expect(screen.getByText('49.87')).toBeInTheDocument() // Z of R1
    expect(screen.getByText('415.0')).toBeInTheDocument() // L in nH/m
    expect(screen.getByText('167.0')).toBeInTheDocument() // C in pF/m
    expect(screen.getByText(/at 6 GHz/)).toBeInTheDocument()
  })

  it('the Problem card names the type chosen (Electrostatic), not the answer kind', async () => {
    await openJob({ dir: DIR, kind: 'electrostatic', name: 'chip', mesh: false, fields: false,
      results: { kind: 'maxwell', nets: ['Q1'], matrix_F: [[1e-13]] } })
    const card = screen.getByText('Problem').closest('.results-card')
    expect(within(card).getByText('Electrostatic')).toBeInTheDocument()
  })

  it('the Mesh tab says it shows the input mesh Palace refined without saving', async () => {
    await openJob({ ...SUMMARY, mesh_kind: 'input-refined' })
    expect(screen.queryByText(/final mesh/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Mesh' }))
    expect(screen.getByText(/the job's input mesh/)).toBeInTheDocument()
    expect(screen.getByText(/Palace refined it in its adaptive passes/)).toBeInTheDocument()
  })

  it('the Mesh tab names the input mesh as the one solved on when there was no refinement', async () => {
    await openJob({ ...SUMMARY, mesh_kind: 'solved' })
    fireEvent.click(screen.getByRole('tab', { name: 'Mesh' }))
    expect(screen.getByText(/also the mesh Palace solved on/)).toBeInTheDocument()
  })

  it('without saved fields it names the real settings', async () => {
    await openJob({ ...SUMMARY, fields: false })
    fireEvent.click(screen.getByRole('tab', { name: 'Fields' }))
    const msg = screen.getByText(/No saved fields/)
    expect(msg.textContent).toMatch(/Modes whose fields are saved/)
    expect(msg.textContent).toMatch(/Save fields every/)
    expect(msg.textContent).not.toMatch(/set "Save fields"/)
  })

  it('colors values on a log or linear scale', () => {
    expect(colormap(0)[0]).toBeCloseTo(0.267)
    expect(colormap(1)[1]).toBeCloseTo(0.906)
    const c = colorize(new Float32Array([1, 10, 100]), 1, 100, true)
    expect(Array.from(c.slice(3, 6)).map((v) => +v.toFixed(3))).toEqual(colormap(0.5).map((v) => +v.toFixed(3)))
    expect(Array.from(colorize(new Float32Array([0, 50]), 0, 100, false).slice(3, 6))).toEqual(colormap(0.5).map((v) => Math.fround(v)))
  })
})
