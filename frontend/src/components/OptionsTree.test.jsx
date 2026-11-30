// OptionsTree: the read-only inspector of a component's Qiskit Metal options
// (shown under the component list in Object mode).
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import OptionsTree from './OptionsTree.jsx'

describe('OptionsTree', () => {
  it('shows "No options." for an empty or missing dict', () => {
    const { rerender } = render(<OptionsTree value={{}} />)
    expect(screen.getByText('No options.')).toBeInTheDocument()
    rerender(<OptionsTree value={null} />)
    expect(screen.getByText('No options.')).toBeInTheDocument()
  })

  it('lists scalars as key / value rows (numbers and booleans as text)', () => {
    render(<OptionsTree value={{ pos_x: '0.3mm', orientation: 90, hfss_wire_bonds: false }} />)
    expect(screen.getByText('pos_x').nextSibling).toHaveTextContent('0.3mm')
    expect(screen.getByText('orientation').nextSibling).toHaveTextContent('90')
    expect(screen.getByText('hfss_wire_bonds').nextSibling).toHaveTextContent('false')
  })

  it('arrays are shown as JSON, null as "null"', () => {
    render(<OptionsTree value={{ anchors: [1, [2, 3]], layer: null }} />)
    expect(screen.getByText('anchors').nextSibling).toHaveTextContent('[1,[2,3]]')
    expect(screen.getByText('layer').nextSibling).toHaveTextContent('null')
  })

  it('nested dicts become collapsible groups (closed by default), recursively', () => {
    const { container } = render(<OptionsTree value={{ connection_pads: { a: { pad_gap: '15um' } } }} />)
    const outer = screen.getByText('connection_pads').closest('details')
    expect(outer).not.toHaveAttribute('open')
    expect(container.querySelectorAll('details.options-group')).toHaveLength(2)
    expect(screen.getByText('pad_gap').nextSibling).toHaveTextContent('15um')
  })
})
