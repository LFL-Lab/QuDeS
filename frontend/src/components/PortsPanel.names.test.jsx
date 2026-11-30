import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import PortsPanel from './PortsPanel.jsx'

// Renaming ports in the PortsPanel (components/PortsPanel.jsx): the name box commits (trimmed) when it loses focus,
// and Enter leaves the box; when the stored name changes from outside (undo, a rename elsewhere) the box shows it.

const PORT = { id: 'p1', name: 'Port1', kind: 'lumped', method: 'edge', length_um: 20, impedance_ohm: 50, renormalize: true, deembed: true, error: null }

describe('PortsPanel names', () => {
  it('Enter commits the new name', () => {
    const onChange = vi.fn()
    render(<PortsPanel ports={[PORT]} onChange={onChange} onHighlight={() => {}} />)
    const name = screen.getByLabelText('Port name')
    name.focus()
    fireEvent.change(name, { target: { value: ' feed ' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(onChange.mock.calls[0][0][0]).toEqual({ ...PORT, name: 'feed' })
  })

  it('a key other than Enter does not commit', () => {
    const onChange = vi.fn()
    render(<PortsPanel ports={[PORT]} onChange={onChange} onHighlight={() => {}} />)
    const name = screen.getByLabelText('Port name')
    fireEvent.change(name, { target: { value: 'x' } })
    fireEvent.keyDown(name, { key: 'Tab' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('the box follows a name changed from outside', () => {
    const onChange = vi.fn()
    const { rerender } = render(<PortsPanel ports={[PORT]} onChange={onChange} onHighlight={() => {}} />)
    rerender(<PortsPanel ports={[{ ...PORT, name: 'Readout' }]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByLabelText('Port name')).toHaveValue('Readout')
  })
})
