import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionPanel from './JunctionPanel.jsx'

// Renaming wires and junctions in the JunctionPanel (components/JunctionPanel.jsx). A name box keeps what is typed
// and commits it (trimmed) when the box loses focus - Enter leaves the box, so Enter commits too. A blank or
// unchanged name is not sent and the box shows the stored name again. When the stored name changes from outside
// (undo, another tab, a rename on the canvas) the box follows it.

const WIRES = [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0], [0.05, 0]] }]
const POINTS = [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0.025, 0], length_um: 2 }]
const renderPanel = (props = {}) => {
  const onChange = vi.fn()
  const view = render(<JunctionPanel wires={WIRES} points={POINTS} layers={[1]} onChange={onChange} onHighlight={() => {}} {...props} />)
  return { onChange, ...view }
}

describe('JunctionPanel names', () => {
  it('Enter commits a new wire name, trimmed', () => {
    const { onChange } = renderPanel()
    const name = screen.getByLabelText('Wire name')
    name.focus()
    fireEvent.change(name, { target: { value: '  feed  ' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0][0][0]).toEqual({ ...WIRES[0], name: 'feed' })
  })

  it('a blank junction name is not sent; the box shows the stored name again', () => {
    const { onChange } = renderPanel()
    const name = screen.getByLabelText('Junction name')
    fireEvent.change(name, { target: { value: '   ' } })
    fireEvent.blur(name)
    expect(onChange).not.toHaveBeenCalled()
    expect(name).toHaveValue('JJ1')
  })

  it('other keys do not commit', () => {
    const { onChange } = renderPanel()
    const name = screen.getByLabelText('Junction name')
    fireEvent.change(name, { target: { value: 'JJx' } })
    fireEvent.keyDown(name, { key: 'a' })
    expect(onChange).not.toHaveBeenCalled()
    expect(name).toHaveValue('JJx')
  })

  it('the name box follows a rename made elsewhere', () => {
    const { rerender, onChange } = renderPanel()
    rerender(<JunctionPanel wires={[{ ...WIRES[0], name: 'bus' }]} points={[{ ...POINTS[0], name: 'JJ_A' }]} layers={[1]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByLabelText('Wire name')).toHaveValue('bus')
    expect(screen.getByLabelText('Junction name')).toHaveValue('JJ_A')
  })
})
