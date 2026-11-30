import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import PortsPanel from './PortsPanel.jsx'

const LUMPED = {
  id: 'p1', name: 'Port1', kind: 'lumped', method: 'edge', length_um: 20, impedance_ohm: 50,
  renormalize: true, deembed: true, error: null,
}
const WAVE = {
  id: 'p2', name: 'Port2', kind: 'wave', width_um: 176, height_um: 176, deembed_um: 0, impedance_ohm: 50,
  renormalize: true, deembed: true,
  error: 'Not on the edge of the chip region: a wave port must sit on the outer boundary of the model.',
}

function renderPanel(props = {}) {
  const onChange = vi.fn()
  render(<PortsPanel ports={[LUMPED, WAVE]} onChange={onChange} onHighlight={() => {}} {...props} />)
  return onChange
}

describe('PortsPanel', () => {
  it('lists both kinds with renormalize (50 ohm) and de-embed on', () => {
    renderPanel()
    expect(screen.getByText('lumped · from edge')).toBeInTheDocument()
    expect(screen.getByText('wave')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Renormalize Port1' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'De-embed Port2' })).toBeChecked()
    expect(screen.getByLabelText('Port1 impedance')).toHaveValue(50)
    expect(screen.getByLabelText('Port2 height')).toHaveValue(176)
  })

  it('wave port bottom z: blank is centered on the metal, a value (e.g. -430, the substrate bottom) starts it there', () => {
    const onChange = renderPanel()
    const z0 = screen.getByLabelText('Port2 bottom z')
    expect(z0).toHaveValue(null)
    expect(z0).toHaveAttribute('placeholder', 'centered')
    expect(screen.queryByLabelText('Port1 bottom z')).toBeNull() // wave ports only
    fireEvent.change(z0, { target: { value: '-430' } })
    fireEvent.blur(z0)
    expect(onChange.mock.calls[0][0][1].z0_um).toBe(-430)
  })

  it('clearing the bottom z centers the wave port on the metal again', () => {
    const onChange = renderPanel({ ports: [LUMPED, { ...WAVE, z0_um: -430 }] })
    const z0 = screen.getByLabelText('Port2 bottom z')
    expect(z0).toHaveValue(-430)
    fireEvent.change(z0, { target: { value: '' } })
    fireEvent.blur(z0)
    expect(onChange.mock.calls[0][0][1].z0_um).toBeNull()
  })

  it('Driven Terminal: a wave port has no integration line to show or draw; a lumped port keeps its line', () => {
    const onDrawLine = vi.fn()
    renderPanel({ terminal: true, onDrawLine })
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows[1]).toHaveTextContent('not used (terminal)')
    expect(within(rows[1]).queryByRole('button', { name: /Draw/ })).toBeNull()
    fireEvent.click(within(rows[0]).getByRole('button', { name: /Draw/ }))
    expect(onDrawLine).toHaveBeenCalledWith('p1')
  })

  it('shows a port error, e.g. a wave port off the region edge', () => {
    renderPanel()
    expect(screen.getByText(/Port2: Not on the edge of the chip region/)).toBeInTheDocument()
  })

  it('edits impedance, de-embed distance and length; deletes a port', () => {
    const onChange = renderPanel()
    const imp = screen.getByLabelText('Port1 impedance')
    fireEvent.change(imp, { target: { value: '75' } })
    fireEvent.blur(imp)
    expect(onChange.mock.calls[0][0][0].impedance_ohm).toBe(75)
    const d = screen.getByLabelText('Port2 de-embed distance')
    fireEvent.change(d, { target: { value: '-20' } })
    fireEvent.blur(d)
    expect(onChange.mock.calls[1][0][1].deembed_um).toBe(-20)
    fireEvent.click(screen.getByRole('checkbox', { name: 'De-embed Port1' }))
    expect(onChange.mock.calls[2][0][0].deembed).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Delete Port2' }))
    expect(onChange.mock.calls[3][0].map((p) => p.id)).toEqual(['p1'])
  })

  it('wave port: Draw asks the viewer to draw the line; a drawn line shows "drawn" and "auto" clears it', () => {
    const onChange = vi.fn()
    const onDrawLine = vi.fn()
    const wave = { ...WAVE, error: null, line: [[-0.5, 0.005], [-0.5, 0.011]], line_user: [[-0.49, 0.005], [-0.49, 0.011]] }
    render(<PortsPanel ports={[LUMPED, wave]} onChange={onChange} onHighlight={() => {}} onDrawLine={onDrawLine} />)
    expect(screen.getByText('drawn')).toBeInTheDocument()
    fireEvent.click(within(screen.getByDisplayValue('Port2').closest('tr')).getByRole('button', { name: /Draw/ }))
    expect(onDrawLine).toHaveBeenCalledWith('p2')
    fireEvent.click(screen.getByRole('button', { name: 'auto' }))
    expect(onChange.mock.calls[0][0][1].line_user).toBeNull()
  })

  it('clicking a port row pins its highlight; clicking again or on its inputs does not', () => {
    const onSelect = vi.fn()
    const { rerender } = render(<PortsPanel ports={[LUMPED]} onChange={() => {}} onHighlight={() => {}} onSelect={onSelect} />)
    const row = screen.getByText('lumped · from edge').closest('tr')
    fireEvent.click(row)
    expect(onSelect).toHaveBeenLastCalledWith('p1')
    fireEvent.click(screen.getByLabelText('Port1 impedance'))
    expect(onSelect).toHaveBeenCalledTimes(1)
    rerender(<PortsPanel ports={[LUMPED]} onChange={() => {}} onHighlight={() => {}} selected="p1" onSelect={onSelect} />)
    expect(row).toHaveClass('selected')
    expect(row).toHaveClass('highlight')
    fireEvent.click(row)
    expect(onSelect).toHaveBeenLastCalledWith(null)
  })
})
