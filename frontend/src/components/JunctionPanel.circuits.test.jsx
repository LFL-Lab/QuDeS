import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionPanel from './JunctionPanel.jsx'

// JunctionPanel's "Junction circuits" section: the template and direction to place, the Place button (it arms the
// viewer's circuit tool), and a row per circuit with its simulate toggle, As, settings, the Lj / Cj / Rj of each of
// its junctions and delete. Circuits from the Design tab (source 'design') keep their settings and cannot be deleted
// here; only their simulate toggle and As change. Edits go out as onCircuitsChange(circuits) (the whole new list).
// No size is filled in: the template to place has its settings empty, marked and listed, and Place waits for them.

const DRAWN = {
  id: 'c1', name: 'SQ1', template: 'squid', simulate: true, source: 'drawn', as: null, at: [0, 0], angle: 0,
  settings: { junction_offset: 1.5, loop_width: 14, cutout: [[0, -0.6], [-1.5, -0.6], [-1.5, 0.6], [0, 0.6]], triangle_sides: 'none' },
  junctions: [{ id: 'jj_a', name: 'SQ1_jj_a' }, { id: 'jj_b', name: 'SQ1_jj_b' }],
}
const FROM_DESIGN = {
  id: 'design:JJ1', name: 'JJ1', template: 'squid', simulate: false, source: 'design', as: null, at: [0, 0], angle: 0,
  component_class: 'JunctionCircuit', settings: { metal_gap: 30, triangle_sides: 'both' },
  junctions: [{ id: 'jj_a', name: 'JJ1_jj_a' }, { id: 'jj_b', name: 'JJ1_jj_b' }],
}
const ROWS = [{ key: 'jj/SQ1_jj_a', lj: '12nH', cj: '2fF', rj: '' }, { key: 'jj/SQ1_jj_b', lj: '14nH', cj: '2fF', rj: '' }]

function renderPanel(props = {}) {
  const handlers = {
    onCircuitsChange: vi.fn(), onCircuitTemplate: vi.fn(), onCircuitAngle: vi.fn(), onPlaceCircuit: vi.fn(),
    setRows: vi.fn(), onHighlight: vi.fn(),
  }
  const utils = render(
    <JunctionPanel wires={[]} points={[]} layers={[1]} onChange={vi.fn()} rows={ROWS} circuits={[DRAWN, FROM_DESIGN]}
      circuitTemplate="squid" circuitAngle={0} {...handlers} {...props} />,
  )
  return { ...handlers, ...utils }
}
const row = (name) => screen.getAllByRole('row').find((r) => within(r).queryByText(name) || within(r).queryByDisplayValue(name))

describe('placing a junction circuit', () => {
  it('the template picker and the direction go to the page; Place arms the viewer tool', () => {
    const v = renderPanel()
    const pick = screen.getByRole('combobox', { name: 'Junction circuit template' })
    expect(pick).toHaveValue('squid')
    expect(within(pick).getAllByRole('option').map((o) => o.value)).toEqual(['single', 'squid'])
    fireEvent.change(pick, { target: { value: 'single' } })
    expect(v.onCircuitTemplate).toHaveBeenCalledWith('single')
    fireEvent.change(screen.getByRole('combobox', { name: 'Junction circuit direction' }), { target: { value: '90' } })
    expect(v.onCircuitAngle).toHaveBeenCalledWith(90)
    fireEvent.click(screen.getByRole('button', { name: 'Place in viewer' }))
    expect(v.onPlaceCircuit).toHaveBeenCalled()
  })

  it('the template to place has its settings empty: marked and listed, Place waits for them; each set one is sent', () => {
    const keys = ['metal_gap', 'loop_width', 'cutout', 'triangle_sides', 'triangle_base']
    const onCircuitSetting = vi.fn()
    renderPanel({ circuitTemplateKeys: keys, circuitSettings: {}, onCircuitSetting })
    // the metal gap is found from the click, and the triangle's sizes wait for triangle_sides
    expect(screen.getByRole('status')).toHaveTextContent('Set these first: loop_width, cutout, triangle_sides.')
    expect(screen.getByRole('button', { name: 'Place in viewer' })).toBeDisabled()
    expect(screen.queryByRole('spinbutton', { name: 'New circuit metal_gap' })).toBeNull()
    const loop = screen.getByRole('spinbutton', { name: 'New circuit loop_width' })
    expect(loop).toHaveValue(null)
    expect(loop).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(loop, { target: { value: '14' } })
    fireEvent.blur(loop)
    expect(onCircuitSetting).toHaveBeenCalledWith('loop_width', 14)
    const cut = screen.getByRole('textbox', { name: 'New circuit cutout' })
    fireEvent.change(cut, { target: { value: '0,-0.6 -1.5,-0.6 -1.5,0.6 0,0.6' } })
    fireEvent.blur(cut)
    expect(onCircuitSetting).toHaveBeenCalledWith('cutout', [[0, -0.6], [-1.5, -0.6], [-1.5, 0.6], [0, 0.6]])
    cleanup()
    const set = { loop_width: 14, cutout: 'none', triangle_sides: 'both' }
    renderPanel({ circuitTemplateKeys: keys, circuitSettings: set, onCircuitSetting: vi.fn() })
    expect(screen.getByRole('status')).toHaveTextContent('Set these first: triangle_base.') // a triangle needs its sizes
    cleanup()
    renderPanel({ circuitTemplateKeys: keys, circuitSettings: { ...set, triangle_sides: 'none' }, onCircuitSetting: vi.fn() })
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: 'Place in viewer' })).toBeEnabled()
  })

  it('while the circuit tool is on, the button says to click in a gap and the hint explains', () => {
    renderPanel({ tool: 'circuit' })
    expect(screen.getByRole('button', { name: 'Click in a gap…' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/Click in a metal gap in the viewer to place the junction circuit/)).toBeInTheDocument()
  })

  it('the section is there with no circuits yet (the picker, no table)', () => {
    renderPanel({ circuits: [] })
    expect(screen.getByRole('combobox', { name: 'Junction circuit template' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Simulate/ })).toBeNull()
  })
})

describe('the circuits table', () => {
  it('toggles simulate, sets As and deletes a drawn circuit', () => {
    const v = renderPanel()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Simulate SQ1' }))
    expect(v.onCircuitsChange).toHaveBeenLastCalledWith([{ ...DRAWN, simulate: false }, FROM_DESIGN])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Simulate JJ1' }))
    expect(v.onCircuitsChange).toHaveBeenLastCalledWith([DRAWN, { ...FROM_DESIGN, simulate: true }])
    fireEvent.change(screen.getByRole('combobox', { name: 'SQ1 as' }), { target: { value: 'rlc' } })
    expect(v.onCircuitsChange).toHaveBeenLastCalledWith([{ ...DRAWN, as: 'rlc' }, FROM_DESIGN])
    fireEvent.click(screen.getByRole('button', { name: 'Delete SQ1' }))
    expect(v.onCircuitsChange).toHaveBeenLastCalledWith([FROM_DESIGN])
  })

  it("edits a drawn circuit's settings (negative positions too); a Design-tab circuit's are read-only", () => {
    const v = renderPanel()
    const offset = screen.getByRole('spinbutton', { name: 'SQ1 junction_offset' })
    fireEvent.change(offset, { target: { value: '-2' } })
    fireEvent.blur(offset)
    expect(v.onCircuitsChange).toHaveBeenLastCalledWith([{ ...DRAWN, settings: { ...DRAWN.settings, junction_offset: -2 } }, FROM_DESIGN])
    // the cut-out: its points as text; 'none' takes it away
    const cut = screen.getByRole('textbox', { name: 'SQ1 cutout' })
    expect(cut).toHaveValue('0,-0.6 -1.5,-0.6 -1.5,0.6 0,0.6')
    fireEvent.change(cut, { target: { value: 'none' } })
    fireEvent.blur(cut)
    expect(v.onCircuitsChange).toHaveBeenLastCalledWith([{ ...DRAWN, settings: { ...DRAWN.settings, cutout: 'none' } }, FROM_DESIGN])
    expect(screen.getByRole('spinbutton', { name: 'JJ1 metal_gap' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'JJ1 triangle_sides' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Delete JJ1' })).toBeNull()
    expect(within(row('JJ1')).getByText('Design tab')).toBeInTheDocument()
  })

  it("shows each junction's Lj row; a circuit that is off has its values disabled", () => {
    const v = renderPanel()
    const top = screen.getByRole('spinbutton', { name: 'SQ1 jj_a Lj' })
    expect(top).toHaveValue(12)
    expect(screen.getByRole('spinbutton', { name: 'SQ1 jj_b Lj' })).toHaveValue(14)
    fireEvent.change(top, { target: { value: '11' } })
    fireEvent.blur(top)
    expect(v.setRows).toHaveBeenCalledWith([{ ...ROWS[0], lj: '11nH' }, ROWS[1]])
    expect(screen.getByRole('spinbutton', { name: 'JJ1 jj_a Lj' })).toBeDisabled()
  })

  it('an error from the backend preview shows on its row', () => {
    renderPanel({ circuitPreviews: { c1: { error: 'The SQUID loop (40 um + its 1.5 um sides) does not fit in the 30 um metal gap.' } } })
    expect(within(row('SQ1')).getByText(/SQUID loop .* does not fit/)).toBeInTheDocument()
  })
})
