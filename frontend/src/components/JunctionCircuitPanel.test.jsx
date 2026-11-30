import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionCircuitPanel from './JunctionCircuitPanel.jsx'

// The Design tab's JunctionCircuit panel, custom circuit: no size is filled in. The modes that add a wire, a junction or a pad
// wait for the sizes they need (listed), and a picked pad's cut-out is the user's polygon, typed as points.

const ENTRY = { params: [
  { name: 'template', type: 'choice', choices: ['single', 'squid', 'custom'], default: 'single' },
  { name: 'settings', type: 'json', default: {}, template_defaults: { single: { metal_gap: null }, squid: { loop_width: null } } },
  { name: 'spec', type: 'json', default: {} }] }
const PAD = { id: 'pad1', at: [0, 0], dir: 0, inset: 1, back: 3, side: 3, shift: 0, cutout: null, triangle: null }
const inst = (spec = { pads: [PAD], wires: [], junctions: [] }) => ({ id: 'J1', component: 'JunctionCircuit', params: { template: 'custom', spec } })

function renderPanel(props = {}) {
  const handlers = { setParams: vi.fn(), onDraw: vi.fn(), onTool: vi.fn() }
  render(<JunctionCircuitPanel inst={inst()} entry={ENTRY} info={null} draw={null}
    tool={{ wireWidth: undefined, junction: {}, pad: {} }} {...handlers} {...props} />)
  return handlers
}

describe('the custom junction circuit panel', () => {
  it('keeps Wires, Junctions and Pads off until the sizes they need are set, and lists them', () => {
    const v = renderPanel()
    const modes = screen.getByRole('group', { name: 'Circuit editor mode' })
    for (const m of ['Wires', 'Junctions', 'Pads']) expect(within(modes).getByRole('button', { name: m })).toBeDisabled()
    expect(within(modes).getByRole('button', { name: 'Select' })).toBeEnabled()
    expect(screen.getByText(/Wires: Set these first: new wire width\./)).toBeInTheDocument()
    expect(screen.getByText(/Pads: Set these first: new pad inset, new pad back, new pad side, new pad shift, new pad cutout\./)).toBeInTheDocument()
    expect(screen.getByLabelText('New wire width (µm)')).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(screen.getByLabelText('New wire width (µm)'), { target: { value: '1.5' } })
    expect(v.onTool).toHaveBeenLastCalledWith({ wireWidth: 1.5, junction: {}, pad: {} })
  })

  it('with every size set, the modes are on', () => {
    renderPanel({ tool: { wireWidth: 1.5, junction: { width: 0.3, finger_length: 1, taper_length: 0.5, gap: 0.2 },
      pad: { inset: 1, back: 3, side: 3, shift: 0, cutout: 'none' } } })
    const modes = screen.getByRole('group', { name: 'Circuit editor mode' })
    for (const m of ['Wires', 'Junctions', 'Pads']) expect(within(modes).getByRole('button', { name: m })).toBeEnabled()
    expect(screen.queryByText(/Set these first/)).toBeNull()
  })

  it("a picked pad's cut-out is typed as points (none for no cut-out), and its triangle is optional", () => {
    const v = renderPanel({ draw: { id: 'J1', mode: 'select', picked: { type: 'pad', id: 'pad1' } } })
    const picked = screen.getByRole('group', { name: 'Picked pad pad1' })
    const cut = within(picked).getByLabelText('Pad cutout')
    expect(cut).toHaveValue('none')
    fireEvent.change(cut, { target: { value: '0,-0.6 -1.5,-0.6 -1.5,0.6 0,0.6' } })
    expect(v.setParams).toHaveBeenLastCalledWith({ spec: { pads: [{ ...PAD, cutout: [[0, -0.6], [-1.5, -0.6], [-1.5, 0.6], [0, 0.6]] }], wires: [], junctions: [] } })
    fireEvent.change(within(picked).getByLabelText('Pad triangle base (µm)'), { target: { value: '6' } })
    expect(v.setParams).toHaveBeenLastCalledWith({ spec: { pads: [{ ...PAD, triangle: { base: 6 } }], wires: [], junctions: [] } })
  })
})
