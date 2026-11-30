import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import designState from '../state/designState.js'
import { PALACE_TABS, SIM_TABS, XSEC_KEYS } from '../sim/simSchema.js'
import { crossSectionLine, crossSectionValues, defaultSettings, designContext, normalizeSettings, validateAll } from '../sim/simSettings.js'
import SimSettings from './SimSettings.jsx'
import { storeThickness } from '../test-utils/processSizes.js'

const DESIGN = {
  units: 'mm',
  chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }],
  layers: [1],
  components: [],
  shapes: [],
}

function mount(props = {}) {
  return render(<SimSettings design={DESIGN} scriptPath="D:\\d\\xsec.py" {...props} />, { wrapper: MemoryRouter })
}

// Picks a simulation in the simulation tab's dropdown: it is then built and its settings are shown.
const pickSim = (key) => fireEvent.change(screen.getByRole('combobox', { name: 'Simulation to build' }), { target: { value: key } })

// Mounted with Q2D picked (its settings show the cross-section editor).
function mountQ2D(props = {}) {
  const r = mount(props)
  pickSim('q2d')
  return r
}

describe('cross-section schema', () => {
  it('the line is stored on the shared model tab, hidden, four optional numbers in mm', () => {
    const section = SIM_TABS.find((t) => t.key === 'model').sections.find((s) => s.title === 'Cross-section line')
    expect(section.when({})).toBe(false)
    expect(section.fields.map((f) => f.key)).toEqual(XSEC_KEYS)
    for (const f of section.fields) expect([f.type, f.unit, f.optional]).toEqual(['number', 'mm', true])
  })

  it('Q2D keys are the ones services/ansys_build.py reads', () => {
    const keys = SIM_TABS.find((t) => t.key === 'q2d')
      .sections.flatMap((s) => s.fields)
      .map((f) => f.key)
      .sort()
    expect(keys).toEqual(
      [
        'adaptive_freq', 'auto_increase_order', 'cap_units', 'design_name', 'export_matrix', 'max_passes', 'min_converged',
        'min_passes', 'percent_error', 'percent_refinement', 'save_fields', 'setup_name', 'sheet_thickness', 'side_margin',
        'solution_order', 'solve_cg', 'solve_inside', 'solve_rl',
      ].sort(),
    )
  })

  it('mode analysis keys are the ones services/palace/manifest.py reads', () => {
    const tab = PALACE_TABS.find((t) => t.key === 'palace_mode')
    expect(tab.runnable).toBe(true)
    expect(tab.sections.flatMap((s) => s.fields).map((f) => f.key).sort()).toEqual(
      ['freq_ghz', 'impedance', 'mesh_max_um', 'mesh_min_um', 'n_modes', 'order', 'save_modes', 'side_margin_um', 'target_index', 'tolerance'],
    )
  })

  it('the Q2D and mode analysis tabs are valid out of the box and send typed values', () => {
    const s = defaultSettings(designContext(DESIGN, 'x.py'))
    const errors = validateAll(s)
    expect(errors.q2d).toEqual({})
    expect(errors.palace_mode).toEqual({})
    const n = normalizeSettings({ ...s, model: { ...s.model, build_sim: 'q2d', ...crossSectionValues([[0, 0], [0.1, 0]]) } })
    expect(n.q2d.enabled).toBe(true)
    expect(n.q3d.enabled).toBe(false)
    expect([n.model.xsec_x1, n.model.xsec_y1, n.model.xsec_x2, n.model.xsec_y2]).toEqual([0, 0, 0.1, 0])
    expect(n.palace_mode.target_index).toBeNull()
  })
})

describe('crossSectionLine / crossSectionValues', () => {
  it('reads a complete line, null while any end is blank or the ends coincide', () => {
    expect(crossSectionLine({ xsec_x1: 0, xsec_y1: 1, xsec_x2: '2', xsec_y2: 3 })).toEqual([[0, 1], [2, 3]])
    expect(crossSectionLine({ xsec_x1: 0, xsec_y1: 1, xsec_x2: '', xsec_y2: 3 })).toBeNull()
    expect(crossSectionLine({ xsec_x1: 1, xsec_y1: 1, xsec_x2: 1, xsec_y2: 1 })).toBeNull()
    expect(crossSectionLine({})).toBeNull()
    expect(crossSectionLine(undefined)).toBeNull()
  })

  it('writes a line into the four keys, blanks for null', () => {
    expect(crossSectionValues([[1, 2], [3, 4]])).toEqual({ xsec_x1: 1, xsec_y1: 2, xsec_x2: 3, xsec_y2: 4 })
    expect(crossSectionValues(null)).toEqual({ xsec_x1: '', xsec_y1: '', xsec_x2: '', xsec_y2: '' })
  })
})

describe('cross-section editor', () => {
  beforeEach(() => {
    localStorage.clear()
    storeThickness(String.raw`D:\\d\\xsec.py`) // the script path as the JSX attribute gives it; thicknesses a user types (illustrative values)
    designState.simTab = 'sim'
    designState.simCollapsed = false
  })

  it('Q2D: Build is blocked until the line is set, then enabled', () => {
    const { rerender } = mountQ2D({ crossSectionSet: null })
    const build = screen.getByRole('button', { name: /Build Q2D/ })
    expect(build).toBeDisabled()
    expect(build).toHaveAttribute('title', expect.stringContaining('Draw the cross-section line first'))
    expect(screen.getByTestId('xsection-summary')).toHaveTextContent('No line yet')
    rerender(<SimSettings design={DESIGN} scriptPath="D:\\d\\xsec.py" crossSectionSet={{ n: 1, line: [[0, 0], [0.1, 0]] }} />)
    expect(screen.getByRole('button', { name: /Build Q2D/ })).toBeEnabled()
    expect(screen.getByTestId('xsection-summary')).toHaveTextContent('Length 100 µm')
  })

  it('typing the end points sets the line, which is reported to the viewer; Reverse and Clear', () => {
    const onCrossSection = vi.fn()
    mountQ2D({ onCrossSection })
    for (const [name, v] of [['A x', '0'], ['A y', '0'], ['B x', '0.2'], ['B y', '0.05']]) {
      fireEvent.change(screen.getByLabelText(`Cross-section ${name}`), { target: { value: v } })
    }
    expect(onCrossSection).toHaveBeenLastCalledWith([[0, 0], [0.2, 0.05]])
    fireEvent.click(screen.getByRole('button', { name: 'Reverse' }))
    expect(onCrossSection).toHaveBeenLastCalledWith([[0.2, 0.05], [0, 0]])
    expect(screen.getByLabelText('Cross-section A x')).toHaveValue(0.2)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onCrossSection).toHaveBeenLastCalledWith(null)
    expect(screen.getByLabelText('Cross-section B y')).toHaveValue(null)
  })

  it('the draw button asks the page to start (or cancel) drawing', () => {
    const onDraw = vi.fn()
    const { rerender } = mountQ2D({ onDrawCrossSection: onDraw })
    fireEvent.click(screen.getByRole('button', { name: /Draw in the viewer/ }))
    expect(onDraw).toHaveBeenCalledTimes(1)
    rerender(<SimSettings design={DESIGN} scriptPath="D:\\d\\xsec.py" onDrawCrossSection={onDraw} drawingCrossSection />)
    expect(screen.getByRole('button', { name: /Cancel drawing/ })).toBeInTheDocument()
  })

  it('a line drawn in the viewer is stored with the settings and survives a remount', () => {
    const { unmount } = mountQ2D({ crossSectionSet: { n: 1, line: [[0.1, 0.2], [0.3, 0.2]] } })
    expect(screen.getByLabelText('Cross-section B x')).toHaveValue(0.3)
    unmount()
    mount() // Q2D is still the one picked
    expect(screen.getByLabelText('Cross-section A y')).toHaveValue(0.2)
  })

  it('Palace mode analysis shows the same editor and blocks Build the same way', () => {
    designState.simTab = 'model'
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Palace' }))
    pickSim('palace_mode')
    expect(screen.getByRole('tab', { name: 'Mode analysis settings' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('xsection-editor')).toBeInTheDocument()
    expect(screen.getByLabelText('Frequency')).toHaveValue(5)
    const blocked = screen.getAllByRole('button').filter((b) => b.disabled && (b.getAttribute('title') || '').includes('Draw the cross-section line first'))
    expect(blocked.length).toBeGreaterThan(0)
  })
})
