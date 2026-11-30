import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionPanel from './JunctionPanel.jsx'

// The "As" column: each junction is a lumped excitation port, an RLC boundary,
// or follows the Driven Modal setting "Junctions as (default)".
//   point.as: null (the default, also for points without the field) | 'port' | 'rlc'
//   the Default option names the effective default (the `defaultAs` prop,
//   'port' | 'rlc'); a pick goes out as onChange(wires, points) like every
//   geometry edit.

const WIRE = { id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0], [0, 0.1]] }
const P1 = { id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.03], length_um: 2, kind: 'single', lines_user: [null] }
const P2 = { id: 'p2', name: 'JJ2', wire: 'w1', pos: [0, 0.06], length_um: 2, kind: 'single', lines_user: [null], as: 'rlc' }

function renderPanel(props = {}) {
  const onChange = vi.fn()
  render(<JunctionPanel wires={[WIRE]} points={[P1, P2]} layers={[1]} onChange={onChange} onHighlight={() => {}} {...props} />)
  return { onChange }
}

describe('JunctionPanel: As column', () => {
  it('has an As select per junction with Default / Lumped port / RLC boundary', () => {
    renderPanel()
    const sel = screen.getByLabelText('JJ1 as')
    expect([...sel.options].map((o) => o.textContent)).toEqual(['Default (port)', 'Port', 'RLC'])
    expect([...sel.options].map((o) => o.value)).toEqual(['', 'port', 'rlc'])
  })

  it('shows the current choice: a point without `as` is Default, an explicit one is selected', () => {
    renderPanel()
    expect(screen.getByLabelText('JJ1 as')).toHaveValue('')
    expect(screen.getByLabelText('JJ2 as')).toHaveValue('rlc')
  })

  it('the Default option names the Driven Modal default', () => {
    renderPanel({ defaultAs: 'rlc' })
    expect(screen.getByRole('option', { name: 'Default (RLC)', selected: true })).toBeInTheDocument()
  })

  it('without a defaultAs prop the default is lumped port', () => {
    renderPanel()
    expect(screen.getAllByRole('option', { name: 'Default (port)' })).toHaveLength(2)
  })

  it('picking an option stores port / rlc, and Default stores null', () => {
    const { onChange } = renderPanel()
    fireEvent.change(screen.getByLabelText('JJ1 as'), { target: { value: 'port' } })
    expect(onChange.mock.calls[0][1].find((p) => p.id === 'p1').as).toBe('port')
    fireEvent.change(screen.getByLabelText('JJ2 as'), { target: { value: '' } })
    const pts = onChange.mock.calls[1][1]
    expect(pts.find((p) => p.id === 'p2').as).toBeNull()
    expect(pts.find((p) => p.id === 'p1').as).toBeUndefined() // the other point is untouched
  })

  it('is disabled while the panel is busy', () => {
    renderPanel({ busy: true })
    expect(screen.getByLabelText('JJ1 as')).toBeDisabled()
  })
})
