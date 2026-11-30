import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import MeanderFromDesign from './MeanderFromDesign.jsx'

// Modules > Meander resonator > From the design: the routes of the loaded design, the mapping of the picked one onto
// Chen's profile (N, d, s, w, g, the bends and lengths against Chen's), the job and its resonances.

const seen = vi.hoisted(() => ({ viewer: null }))
vi.mock('./DesignViewer.jsx', () => ({
  default: (props) => {
    seen.viewer = props
    return <div data-testid="viewer" />
  },
}))
vi.mock('./SaveSimulation.jsx', () => ({ default: () => null }))
vi.mock('./LineChart.jsx', () => ({ default: () => <p>plot</p> }))
vi.mock('./MeanderCuts.jsx', () => ({ default: ({ result }) => <p>{result.mesh.cuts.length} cuts</p> }))

const SCRIPT = 'D:\\designs\\made_up.py'
const DESIGN = { units: 'um', components: [], shapes: [], ground: [] }
const POLY = [[[[0, 0], [10, 0], [10, 5], [0, 0]]]]
const PROFILE = {
  n: 5, d_um: 1499, s_um: 70, w_um: 12, g_um: 7, pitch_spread: 0,
  straights: [{ length_um: 1799, beyond_low_um: 300, beyond_high_um: 0 }, { length_um: 1499, beyond_low_um: 0, beyond_high_um: 0 }],
  bends: [{ side: 'far', drawn_um: 110.8, chen_um: 219.9 }],
  lead_in: [{ length_um: 300, w_um: 12, g_um: 7 }], tail: [{ length_um: 200, w_um: 12, g_um: 7 }],
  meander_chen_um: 8375, drawn_um: 8439, chen_um: 8875, difference_um: 436,
  parts: { coupled: POLY, bends: POLY, connecting: POLY },
}
const ENDS = [{ which: 'start', kind: 'open', meets: '' }, { which: 'end', kind: 'short', meets: '' }]
const ROUTES = [
  { component: 'res1', w_um: 12, g_um: 7, length_um: 8439, line_um: 8439, n: 5, ends: ENDS, resonator: true },
  { component: 'feed', w_um: 12, g_um: 7, length_um: 4000, line_um: 4000, n: 0, ends: ENDS, resonator: false },
]
const RESULT = {
  route: 'res1', profile: PROFILE, ends: ENDS, far: 'short', notes: [], modes_ghz: [3.4565, 10.265], unmeandered_f0_ghz: 3.9,
  z0_single_ohm: 50.2, v_single_over_c: 0.4, lines: { L1_nH_m: 420, C1_pF_m: 170 },
  sweep: { f_ghz: [2, 3], abs_z_ohm: [1, 2] }, mesh: { cuts: [{ index: 0 }, { index: 1 }] },
}

function mountPage() {
  return render(<MemoryRouter><MeanderFromDesign /></MemoryRouter>)
}

describe('MeanderFromDesign', () => {
  beforeEach(() => {
    localStorage.clear()
    seen.viewer = null
    vi.spyOn(api.design, 'current').mockResolvedValue({ design: DESIGN, script_path: SCRIPT })
    vi.spyOn(api.meanderDesign, 'palace').mockResolvedValue({ ok: true, detail: 'Palace' })
    vi.spyOn(api.meanderDesign, 'status').mockResolvedValue({ state: 'idle' })
    vi.spyOn(api.meanderDesign, 'routes').mockResolvedValue({ routes: ROUTES })
    vi.spyOn(api.meanderDesign, 'preview').mockResolvedValue({ route: 'res1', profile: PROFILE, ends: ENDS, far: 'short', notes: [] })
  })

  it('says so when no design is loaded', async () => {
    api.design.current.mockResolvedValue(null)
    mountPage()
    expect(await screen.findByText(/No design is loaded/)).toBeInTheDocument()
  })

  it('picks the resonator and shows how the drawn line maps onto the profile', async () => {
    mountPage()
    expect(await screen.findByText(/How the drawn line maps onto Chen/)).toBeInTheDocument()
    expect(api.meanderDesign.preview).toHaveBeenCalledWith('res1', undefined)
    expect(screen.getByText(/300 µm \(w 12, g 7\)/)).toBeInTheDocument()
    expect(screen.getByText(/Bends: drawn length against Chen/)).toHaveTextContent('219.91')
    expect(screen.getByText('8439 µm')).toBeInTheDocument()
    expect(screen.getByText('8875 µm')).toBeInTheDocument()
    // The viewer shows the coupled block, the bends and the connecting lines, and the picked route.
    expect(seen.viewer.overlay.map((o) => o.tone)).toEqual(['self', 'bend', 'single'])
    expect(seen.viewer.selectedComponents).toEqual(['res1'])
    // The feedline is not listed until every route is.
    expect(screen.queryByText('feed')).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/Show every route/))
    expect(screen.getByText('feed')).toBeInTheDocument()
  })

  it('runs the job with the inputs and shows the resonances', async () => {
    vi.spyOn(api.meanderDesign, 'estimate').mockResolvedValue({ state: 'running', request: { route: 'res1' }, progress: { stage: 'x' } })
    mountPage()
    await screen.findByText(/How the drawn line maps onto Chen/)
    fireEvent.change(screen.getByLabelText('r_bend'), { target: { value: '0.5' } })
    api.meanderDesign.status.mockResolvedValue({ state: 'done', request: { route: 'res1', f_min_ghz: '2', f_max_ghz: '12' }, result: RESULT })
    fireEvent.click(screen.getByRole('button', { name: /Find the resonances/ }))
    await waitFor(() => expect(api.meanderDesign.estimate).toHaveBeenCalled())
    const [, opts] = api.meanderDesign.estimate.mock.calls[0]
    expect(opts).toMatchObject({ route: 'res1', r_bend: '0.5', f_min_ghz: '2' })
    expect(opts).not.toHaveProperty('xsec_method')
    expect(await screen.findByText('3.4565 GHz', {}, { timeout: 3000 })).toBeInTheDocument()
    expect(screen.getByText('2 cuts')).toBeInTheDocument()
  })

  it('says so, and will not run, when Palace is not available', async () => {
    api.meanderDesign.palace.mockResolvedValue({ ok: false, detail: 'palace not found' })
    mountPage()
    expect(await screen.findByText(/Palace is not available on this computer/)).toHaveTextContent('palace not found')
    await screen.findByText(/How the drawn line maps onto Chen/)
    expect(screen.getByRole('button', { name: /Find the resonances/ })).toBeDisabled()
    expect(screen.queryByLabelText('Cross-section solver')).not.toBeInTheDocument()
  })

  it('shows why a route cannot be read', async () => {
    api.meanderDesign.preview.mockRejectedValue(new Error('400: res1 branches'))
    mountPage()
    expect(await screen.findByText(/res1 branches/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Find the resonances/ })).toBeDisabled()
  })

  describe('with the layout open in GDS 4 Fab as the source', () => {
    const LAYERS = {
      path: 'D:/chips/meander.gds', cell: 'TOP', roles: { metal: 'Metal', cut: 'Cut-out', ignore: 'Ignore' },
      layers: [{ key: '1/0', polygons: 2, area_um2: 6e5, role: 'metal' }, { key: '20/0', polygons: 1, area_um2: 400, role: 'ignore' }],
    }
    const BODIES = {
      bbox: [0, 0, 100, 100], notes: [],
      bodies: [
        { name: 'ground', kind: 'body', ground: true, area_um2: 1, bbox: [0, 0, 1, 1], polygons: POLY },
        { name: 'strip_1', kind: 'strip', ground: false, area_um2: 1, bbox: [0, 0, 1, 1], polygons: POLY },
      ],
    }
    const GDS_ROUTES = [{ component: 'strip_1', w_um: 12, g_um: 7, length_um: 8439, line_um: 8439, n: 5, ends: ENDS, resonator: true }]
    const REF = { doc_id: 'doc1', cell: 'TOP', roles: {}, strip_um: null, path: 'D:/chips/meander.gds' }

    beforeEach(() => {
      sessionStorage.clear()
      vi.spyOn(api.gdsfab, 'describe').mockResolvedValue({ id: 'doc1', path: 'D:/chips/meander.gds', cells: [{ name: 'TOP' }], top_cells: ['TOP'] })
      vi.spyOn(api.gdsSource, 'layers').mockResolvedValue(LAYERS)
      vi.spyOn(api.gdsSource, 'bodies').mockResolvedValue(BODIES)
      // The Simulate design has res1 and feed; the GDS cell has strip_1.
      api.meanderDesign.routes.mockImplementation(async (gds) => ({ routes: gds ? GDS_ROUTES : ROUTES }))
      api.meanderDesign.preview.mockImplementation(async (route) => ({ route, profile: PROFILE, ends: ENDS, far: 'short', notes: [] }))
    })

    const useGds = () => fireEvent.click(screen.getByRole('radio', { name: 'GDS 4 Fab' }))

    it('says so when nothing is open in GDS 4 Fab', async () => {
      mountPage()
      await screen.findByText(/How the drawn line maps onto Chen/)
      useGds()
      expect(await screen.findByText(/No layout is open in GDS 4 Fab/)).toBeInTheDocument()
      expect(api.gdsSource.layers).not.toHaveBeenCalled()
    })

    it('reads the cell with its roles, lists its routes and maps the picked one', async () => {
      sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'doc1', cell: 'TOP' }))
      mountPage()
      await screen.findByText(/How the drawn line maps onto Chen/)
      useGds()
      const table = await screen.findByRole('table', { name: 'Layers' })
      expect(within(table).getByLabelText('Role of layer 1/0')).toHaveValue('metal')
      await waitFor(() => expect(api.meanderDesign.routes).toHaveBeenLastCalledWith(REF))
      await waitFor(() => expect(api.meanderDesign.preview).toHaveBeenLastCalledWith('strip_1', REF))
      expect(await screen.findByText('strip_1')).toBeInTheDocument()
      // The viewer draws the bodies, the strip as a component of its own.
      await waitFor(() => expect(seen.viewer.design.shapes.map((x) => x.component)).toEqual(['strip_1']))
      // A strip width entered is sent and remembered for the file.
      fireEvent.change(screen.getByLabelText('Signal strip width (µm)'), { target: { value: '30' } })
      await waitFor(() => expect(api.gdsSource.bodies).toHaveBeenLastCalledWith({ ...REF, strip_um: 30 }))
      expect(JSON.parse(localStorage.getItem('qudes.gdsSource.v1:D:/chips/meander.gds')).strip_um).toBe('30')
    })

    it('drops a picked route that a new strip width has removed', async () => {
      sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'doc1', cell: 'TOP' }))
      mountPage()
      await screen.findByText(/How the drawn line maps onto Chen/)
      useGds()
      await waitFor(() => expect(api.meanderDesign.preview).toHaveBeenLastCalledWith('strip_1', REF))
      api.meanderDesign.routes.mockImplementation(async () => ({ routes: [{ ...GDS_ROUTES[0], component: 'body_2' }] }))
      fireEvent.change(screen.getByLabelText('Signal strip width (µm)'), { target: { value: '30' } })
      await waitFor(() => expect(api.meanderDesign.preview).toHaveBeenLastCalledWith('body_2', { ...REF, strip_um: 30 }))
    })

    it('runs the job on the GDS cell', async () => {
      sessionStorage.setItem('qudes.gdsfab.open', JSON.stringify({ id: 'doc1', cell: 'TOP' }))
      vi.spyOn(api.meanderDesign, 'estimate').mockResolvedValue({ state: 'running', request: { route: 'strip_1' }, progress: { stage: 'x' } })
      mountPage()
      await screen.findByText(/How the drawn line maps onto Chen/)
      useGds()
      await screen.findByRole('table', { name: 'Layers' })
      const run = screen.getByRole('button', { name: /Find the resonances/ })
      await waitFor(() => expect(run).toBeEnabled())
      fireEvent.click(run)
      await waitFor(() => expect(api.meanderDesign.estimate).toHaveBeenCalled())
      const [settings, opts, gds] = api.meanderDesign.estimate.mock.calls[0]
      expect(settings).toEqual({ model: {} })
      expect(opts).toMatchObject({ route: 'strip_1' })
      expect(gds).toEqual(REF)
    })
  })
})
