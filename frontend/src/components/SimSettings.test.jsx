import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import designState from '../state/designState.js'
import SimSettings from './SimSettings.jsx'
import { storeThickness } from '../test-utils/processSizes.js'

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }],
  layers: [1],
  components: [{ name: 'Q1', pins: [{ name: 'a', middle: [0.4, 0.2], normal: [1, 0], width: 0.01, gap: 0.006 }] }],
  shapes: [{ id: 0, component: 'Q1', element: 'rect_jj', kind: 'junction', helper: false }],
}

function renderIt(path = 'D:\\d\\chip.py') {
  storeThickness(path) // the substrate and metal thicknesses a user types (illustrative; the app has none)
  return render(<SimSettings design={DESIGN} scriptPath={path} />, { wrapper: MemoryRouter })
}

// The simulation tab shows the simulation picked in its dropdown (which is also the one built).
const simPicker = () => screen.getByRole('combobox', { name: 'Simulation to build' })
function pickSim(key) {
  fireEvent.change(simPicker(), { target: { value: key } })
}

describe('SimSettings', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })

  it('has the shared model tab, one simulation tab with a dropdown of the six simulations, and the build tab', () => {
    renderIt()
    const names = screen.getAllByRole('tab').map((t) => t.textContent)
    expect(names).toEqual(['Model & GDS', 'Simulation', 'Build & results'])
    const options = within(simPicker()).getAllByRole('option').map((o) => o.textContent)
    expect(options).toEqual(['Maxwell 3D', 'Q3D', 'Q2D', 'HFSS Eigenmode', 'HFSS Driven Modal', 'HFSS Driven Terminal'])
  })

  it('shows fields for the picked simulation and counts problems on the tab and in the dropdown', () => {
    renderIt()
    pickSim('eigenmode')
    expect(screen.getByRole('tab', { name: 'HFSS Eigenmode settings' })).toHaveAttribute('aria-selected', 'true')
    const input = screen.getByLabelText('Number of modes')
    expect(input).toHaveValue(4)
    fireEvent.change(input, { target: { value: '0' } })
    expect(screen.getByText('Min 1')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'HFSS Eigenmode settings' })).toHaveTextContent('1')
    expect(within(simPicker()).getByRole('option', { name: 'HFSS Eigenmode (1 problem)' })).toBeInTheDocument()
  })

  it('shows solver-specific fields only when they apply', () => {
    renderIt()
    pickSim('maxwell')
    expect(screen.queryByLabelText('Stop time')).toBeNull()
    fireEvent.change(screen.getByLabelText('Solution type'), { target: { value: 'Transient' } })
    expect(screen.getByLabelText('Stop time')).toBeInTheDocument()
  })

  it('adds a driven-modal port at a component pin', () => {
    renderIt()
    pickSim('drivenmodal')
    fireEvent.change(screen.getByLabelText('Add port at a component pin'), { target: { value: 'Q1.a' } })
    const row = screen.getByDisplayValue('Port1_Q1_a').closest('tr')
    expect(within(row).getByLabelText('x')).toHaveValue(0.4)
    expect(within(row).getByLabelText('Faces')).toHaveValue('+x')
  })

  it('remembers settings per script', () => {
    const { unmount } = renderIt()
    fireEvent.change(screen.getByLabelText('Top cell name'), { target: { value: 'CHIP' } })
    unmount()
    renderIt()
    expect(screen.getByLabelText('Top cell name')).toHaveValue('CHIP')
    renderIt('D:\\d\\other.py')
    expect(screen.getAllByLabelText('Top cell name')[1]).toHaveValue('TOP')
  })
})

describe('choosing the simulation to build', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })

  it('one dropdown of the simulations; the build button follows the choice', () => {
    render(<SimSettings design={DESIGN} scriptPath="choice.py" />, { wrapper: MemoryRouter })
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    expect(within(simPicker()).getAllByRole('option')).toHaveLength(6)
    expect(simPicker()).toHaveValue('q3d')
    expect(screen.getByRole('button', { name: /Build Q3D/ })).toBeInTheDocument()
    pickSim('eigenmode')
    expect(simPicker()).toHaveValue('eigenmode')
    expect(screen.queryByRole('button', { name: /Build Q3D/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Build HFSS Eigenmode/ })).toBeInTheDocument()
    expect(screen.queryByLabelText('Include in build')).toBeNull()
  })

  it('HFSS Driven Terminal is in the dropdown; picking it shows its port reference and builds it', () => {
    render(<SimSettings design={DESIGN} scriptPath="terminal.py" />, { wrapper: MemoryRouter })
    expect(within(simPicker()).getByRole('option', { name: 'HFSS Driven Terminal' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Port reference conductor')).toBeNull()
    pickSim('driventerminal')
    expect(screen.getByRole('tab', { name: 'HFSS Driven Terminal settings' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByLabelText('Port reference conductor')).toHaveValue('line_end')
    expect(screen.getByLabelText('Design name')).toHaveValue('HFSS_DrivenTerminal')
    expect(screen.getByRole('button', { name: /Build HFSS Driven Terminal/ })).toBeInTheDocument()
    // Driven Modal has no port reference.
    pickSim('drivenmodal')
    expect(screen.queryByLabelText('Port reference conductor')).toBeNull()
    expect(screen.getByRole('button', { name: /Build HFSS Driven Modal/ })).toBeInTheDocument()
  })
})

describe('building saves the AEDT project where the settings say, without a dialog', () => {
  async function withFetch(pick, body) {
    localStorage.clear()
    designState.simCollapsed = false
    const calls = []
    const orig = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace('/api', '')
      if (opts?.method === 'POST') calls.push({ path, body: JSON.parse(opts.body) })
      const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/sim/aedt-path') return json(pick)
      if (path === '/sim/jobs') return json({ id: 'j1', status: 'running', action: 'build', log: [], paths: {} })
      return new Response('null', { status: 200 })
    })
    try {
      storeThickness('pick.py')
      render(<SimSettings design={DESIGN} scriptPath="pick.py" />, { wrapper: MemoryRouter })
      await body(calls)
    } finally {
      globalThis.fetch = orig
    }
  }

  it('the project folder and name the settings give are used for the build and shown in the project settings', async () => {
    await withFetch({ path: 'C:/runs/my_qubit.aedt', directory: 'C:/runs', name: 'my_qubit' }, async (calls) => {
      fireEvent.click(screen.getByRole('button', { name: /^Build Q3D/ }))
      await waitFor(() => expect(calls.some((c) => c.path === '/sim/jobs')).toBe(true))
      const job = calls.find((c) => c.path === '/sim/jobs').body
      expect(job.settings.model).toMatchObject({ project_name: 'my_qubit', project_dir: 'C:/runs' })
      fireEvent.click(screen.getByRole('tab', { name: 'Model & GDS' }))
      expect(screen.getByLabelText('Project name')).toHaveValue('my_qubit')
      expect(screen.getByLabelText('Project folder')).toHaveValue('C:/runs')
      expect(calls.some((c) => c.path === '/sim/pick-aedt-save')).toBe(false) // no save dialog
    })
  })
})

describe('deleting the AEDT project', () => {
  it('lists the files, asks, then deletes', async () => {
    localStorage.clear()
    designState.simCollapsed = false
    const calls = []
    const orig = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, opts) => {
      if (!String(url).includes('delete-project')) return new Response('null', { status: 200 })
      const body = JSON.parse(opts.body)
      calls.push(body.dry_run)
      return new Response(JSON.stringify({ paths: ['D:/d/chip.aedt', 'D:/d/chip.aedtresults'], deleted: !body.dry_run }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    try {
      storeThickness('del.py')
      render(<SimSettings design={DESIGN} scriptPath="del.py" />, { wrapper: MemoryRouter })
      fireEvent.click(screen.getByRole('button', { name: /Delete AEDT/ }))
      expect(await screen.findByText('Deleted chip.aedt, chip.aedtresults.')).toBeInTheDocument()
      expect(confirm.mock.calls[0][0]).toContain('D:/d/chip.aedtresults')
      expect(calls).toEqual([true, false])
    } finally {
      globalThis.fetch = orig
      confirm.mockRestore()
    }
  })
})

describe('vacuum box', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })

  it('"Include vacuum box" is on by default and hides the box sizes when it is turned off', () => {
    renderIt()
    const box = screen.getByLabelText('Include vacuum box')
    expect(box).toBeChecked()
    for (const label of ['Above chip top surface', 'Below substrate bottom', 'Margin in x', 'Margin in y']) {
      expect(screen.getByLabelText(label)).toBeInTheDocument()
    }
    fireEvent.click(box)
    expect(box).not.toBeChecked()
    for (const label of ['Above chip top surface', 'Below substrate bottom', 'Margin in x', 'Margin in y']) {
      expect(screen.queryByLabelText(label)).toBeNull()
    }
    fireEvent.click(box)
    expect(screen.getByLabelText('Margin in x')).toHaveValue(0)
  })

  it('a hidden box size cannot block the build', () => {
    renderIt()
    fireEvent.change(screen.getByLabelText('Above chip top surface'), { target: { value: '-5' } })
    expect(screen.getByText('Min 0')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Include vacuum box'))
    expect(screen.queryByText('Min 0')).toBeNull()
  })
})

describe('setups', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })
  const setupsBar = () => screen.getByRole('tablist', { name: 'Setups' })
  const stored = () => {
    const key = Object.keys(localStorage).find((k) => k.includes('simSettings') && k.includes('chip.py'))
    return JSON.parse(localStorage.getItem(key)).settings
  }

  it('a driven simulation starts with one setup and its sweep; Add setup makes a second one, shown, with its own values', () => {
    renderIt()
    pickSim('drivenmodal')
    expect(within(setupsBar()).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Setup1 · 1 sweep'])
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ }))
    const [one, two] = within(setupsBar()).getAllByRole('tab')
    expect(two).toHaveTextContent('Setup2 · 1 sweep')
    expect(two).toHaveAttribute('aria-selected', 'true')
    // the setup fields now edit Setup2 only
    expect(screen.getByLabelText('Setup name')).toHaveValue('Setup2')
    fireEvent.change(screen.getByLabelText('Solution frequency'), { target: { value: '7' } })
    fireEvent.click(one)
    expect(screen.getByLabelText('Setup name')).toHaveValue('Setup1')
    expect(screen.getByLabelText('Solution frequency')).toHaveValue(10)
    expect(stored().drivenmodal.more_setups[0]).toMatchObject({ setup_name: 'Setup2', solution_freq: '7' })
  })

  it('each setup has its own sweeps: none, one or several', () => {
    renderIt()
    pickSim('drivenmodal')
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ })) // Setup2, shown
    fireEvent.click(screen.getByRole('button', { name: /Remove/ })) // its only sweep
    expect(screen.getByText(/No sweeps: this setup solves at the solution frequency only/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ })) // Setup3, a copy of Setup2: no sweep
    fireEvent.click(screen.getByRole('button', { name: /Add sweep/ }))
    fireEvent.click(screen.getByRole('button', { name: /Add sweep/ }))
    expect(within(setupsBar()).getAllByRole('tab').map((t) => t.textContent))
      .toEqual(['Setup1 · 1 sweep', 'Setup2 · 0 sweeps', 'Setup3 · 2 sweeps'])
    const s = stored().drivenmodal
    expect(s.sweeps).toHaveLength(1)
    expect(s.more_setups.map((m) => m.sweeps.length)).toEqual([0, 2])
  })

  it('a later setup with a problem shows it on its chip; Delete this setup removes the one shown', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderIt()
    pickSim('q3d')
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ }))
    fireEvent.change(screen.getByLabelText('Setup name'), { target: { value: 'Setup1' } })
    expect(screen.getByText('Another setup has this name')).toBeInTheDocument()
    expect(within(setupsBar()).getAllByRole('tab')[1]).toHaveTextContent('1')
    fireEvent.click(screen.getByRole('button', { name: /Delete this setup/ }))
    expect(within(setupsBar()).getAllByRole('tab')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /Delete this setup/ })).toBeNull() // the last one stays
    confirm.mockRestore()
  })
})

describe('Driven Terminal: solve ports only', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })

  const chips = () => within(screen.getByRole('tablist', { name: 'Setups' })).getAllByRole('tab').map((t) => t.textContent)

  it('is a per-setup checkbox of Driven Terminal only, off by default', () => {
    renderIt()
    pickSim('drivenmodal')
    expect(screen.queryByLabelText('Solve ports only')).toBeNull()
    pickSim('driventerminal')
    expect(screen.getByLabelText('Solve ports only')).not.toBeChecked()
  })

  it('ticking it names the setup PortsOnly and takes its sweeps away; unticking gives it a SetupN name and its sweeps back', () => {
    renderIt()
    pickSim('driventerminal')
    expect(screen.getByRole('button', { name: /Add sweep/ })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Solve ports only'))
    expect(screen.getByLabelText('Setup name')).toHaveValue('PortsOnly')
    expect(screen.queryByRole('button', { name: /Add sweep/ })).toBeNull() // no Frequency sweeps section
    // no adaptive passes either, as in AEDT; the solution frequency stays
    for (const label of ['Maximum Δ S', 'Maximum passes', 'Minimum passes', 'Minimum converged passes', 'Refinement per pass']) {
      expect(screen.queryByLabelText(label)).toBeNull()
    }
    expect(screen.getByLabelText('Solution frequency')).toBeInTheDocument()
    expect(chips()).toEqual(['PortsOnly · ports only'])
    fireEvent.click(screen.getByLabelText('Solve ports only'))
    expect(screen.getByLabelText('Setup name')).toHaveValue('Setup1')
    expect(chips()).toEqual(['Setup1 · 1 sweep'])
    expect(screen.getByLabelText('Maximum passes')).toBeInTheDocument()
  })

  it('two ports-only setups are PortsOnly and PortsOnly2; a full setup next to them keeps its sweeps', () => {
    renderIt()
    pickSim('driventerminal')
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ })) // Setup2 (full)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Setups' })).getAllByRole('tab')[0])
    fireEvent.click(screen.getByLabelText('Solve ports only'))
    fireEvent.click(screen.getByRole('button', { name: /Add setup/ })) // a copy of PortsOnly: ports only too
    expect(chips()).toEqual(['PortsOnly · ports only', 'Setup2 · 1 sweep', 'PortsOnly2 · ports only'])
    expect(screen.getByLabelText('Solve ports only')).toBeChecked()
  })
})

describe('the process thicknesses are the user’s', () => {
  it('until the substrate and a 3D-solid layer have a thickness, Build is blocked and says which ones to set', () => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
    render(<SimSettings design={DESIGN} scriptPath="blank.py" />, { wrapper: MemoryRouter })
    const build = screen.getByRole('button', { name: /Build Q3D/ })
    expect(build).toBeDisabled()
    expect(build.getAttribute('title')).toContain('Set the substrate thickness (Model & GDS, Substrate)')
    expect(build.getAttribute('title')).toContain('Set the thickness of layer 1 (metal_L1), a 3D solid (Model & GDS, Layer stack)')
    // typed (illustrative values): nothing blocks
    fireEvent.change(within(screen.getByRole('group', { name: 'Substrate' })).getByLabelText('Thickness'), { target: { value: '430' } })
    const table = document.querySelector('[data-tour="table-layers"]')
    fireEvent.change(within(table).getAllByLabelText('Thickness')[0], { target: { value: '150' } })
    expect(screen.getByRole('button', { name: /Build Q3D/ })).toBeEnabled()
  })

  it("shows the design's GDS grid the simulation inputs are made on", () => {
    renderIt()
    expect(screen.getByTestId('sim-gds-grid').textContent).toBe('GDS grid 1 nm')
    render(<SimSettings design={{ ...DESIGN, gds_grid_um: [0.005, 0.001] }} scriptPath="D:\d\two.py" />, { wrapper: MemoryRouter })
    expect(screen.getAllByTestId('sim-gds-grid')[1].textContent).toBe('GDS grid 5 nm, then 1 nm')
  })
})
