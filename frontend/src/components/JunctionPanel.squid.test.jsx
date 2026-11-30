import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionPanel from './JunctionPanel.jsx'
import { quantityIn } from '../sim/junctionValues.js'

const WIRE = { id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0], [0, 0.1]] }
const POINT = { id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.05], length_um: 2, kind: 'single', lines_user: [null] }

function renderPanel(point = POINT) {
  const onChange = vi.fn()
  const onDrawLine = vi.fn()
  render(<JunctionPanel wires={[WIRE]} points={[point]} layers={[1]} onChange={onChange} onHighlight={() => {}}
    onDrawLine={onDrawLine} />)
  return { onChange, onDrawLine }
}

describe('JunctionPanel types', () => {
  it('a single junction: type dropdown, one integration line (pad -> ground by default)', () => {
    const { onChange, onDrawLine } = renderPanel()
    const type = screen.getByLabelText('JJ1 type')
    expect(type).toHaveValue('single')
    expect(screen.getAllByText('pad → ground')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Draw the integration line of JJ1' }))
    expect(onDrawLine).toHaveBeenCalledWith('p1', 0)
    fireEvent.change(type, { target: { value: 'squid_asym' } })
    expect(onChange).not.toHaveBeenCalled() // a SQUID waits for its loop size
    for (const [label, v] of [['JJ1 loop width', '9'], ['JJ1 loop length', '12']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: v } })
      fireEvent.blur(screen.getByLabelText(label))
    }
    expect(onChange.mock.calls[0][1][0]).toMatchObject({ kind: 'squid_asym', loop_w_um: 9, loop_h_um: 12, lines_user: [] })
  })

  it('a SQUID: loop size and a line per junction (A, B); a drawn one resets to auto', () => {
    const squid = { ...POINT, kind: 'squid_sym', loop_w_um: 12, loop_h_um: 14, lines_user: [[[0, 0.06], [0, 0.04]], null] }
    const { onChange, onDrawLine } = renderPanel(squid)
    expect(screen.getByLabelText('JJ1 loop width')).toHaveValue(12)
    expect(screen.getByLabelText('JJ1 loop length')).toHaveValue(14)
    expect(screen.getByText('drawn')).toBeInTheDocument()
    expect(screen.getByText('pad → ground')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Draw the integration line of JJ1 B' }))
    expect(onDrawLine).toHaveBeenCalledWith('p1', 1)
    fireEvent.click(screen.getByRole('button', { name: 'auto' }))
    expect(onChange.mock.calls[0][1][0].lines_user).toEqual([null, null])
  })

  it('Lj / Cj / Rj next to the junction: plain numbers, units in the titles, saved as quantities', () => {
    const setRows = vi.fn()
    const rows = [{ key: 'jj/JJ1', lj: '10nH', cj: '0fF', rj: '' }]
    render(<JunctionPanel wires={[WIRE]} points={[POINT]} layers={[1]} onChange={() => {}} onHighlight={() => {}}
      rows={rows} setRows={setRows} />)
    for (const t of ['Lj (nH)', 'Cj (fF)', 'Rj (kΩ)']) expect(screen.getByText(t)).toBeInTheDocument()
    const lj = screen.getByLabelText('JJ1 Lj')
    expect(lj).toHaveValue(10)
    fireEvent.change(lj, { target: { value: '12.5' } })
    fireEvent.blur(lj)
    expect(setRows.mock.calls[0][0][0]).toMatchObject({ lj: '12.5nH' })
    const rj = screen.getByLabelText('JJ1 Rj')
    fireEvent.change(rj, { target: { value: '8' } })
    fireEvent.blur(rj)
    expect(setRows.mock.calls[1][0][0]).toMatchObject({ rj: '8kOhm' })
  })

  it('an asymmetric SQUID has values per junction (A, B)', () => {
    const setRows = vi.fn()
    const squid = { ...POINT, kind: 'squid_asym', lines_user: [null, null] }
    const rows = [{ key: 'jj/JJ1/a', lj: '8nH', cj: '1fF', rj: '' }, { key: 'jj/JJ1/b', lj: '12nH', cj: '2fF', rj: '' }]
    render(<JunctionPanel wires={[WIRE]} points={[squid]} layers={[1]} onChange={() => {}} onHighlight={() => {}}
      rows={rows} setRows={setRows} />)
    expect(screen.getByLabelText('JJ1 A Lj')).toHaveValue(8)
    expect(screen.getByLabelText('JJ1 B Lj')).toHaveValue(12)
    fireEvent.change(screen.getByLabelText('JJ1 B Cj'), { target: { value: '3' } })
    fireEvent.blur(screen.getByLabelText('JJ1 B Cj'))
    expect(setRows.mock.calls[0][0][1]).toMatchObject({ key: 'jj/JJ1/b', cj: '3fF' })
  })

  it('reads stored quantities in the column units', () => {
    expect(quantityIn('2000pH', 'lj')).toBe('2')
    expect(quantityIn('0.002pF', 'cj')).toBe('2')
    expect(quantityIn('500Ohm', 'rj')).toBe('0.5')
    expect(quantityIn('', 'rj')).toBe('')
  })

  it('Lj calculator: length, width, Jc -> Ic and Lj, Calculate puts it in the box (4 decimals)', () => {
    localStorage.clear()
    const setRows = vi.fn()
    render(<JunctionPanel wires={[WIRE]} points={[POINT]} layers={[1]} onChange={() => {}} onHighlight={() => {}}
      rows={[{ key: 'jj/JJ1', lj: '10nH', cj: '0fF', rj: '' }]} setRows={setRows} />)
    fireEvent.click(screen.getByRole('button', { name: 'JJ1 Lj calculator' }))
    fireEvent.change(screen.getByLabelText('Length (µm)'), { target: { value: '0.2' } })
    fireEvent.change(screen.getByLabelText('Width (µm)'), { target: { value: '0.15' } })
    fireEvent.change(screen.getByLabelText('Jc (µA/µm²)'), { target: { value: '1' } })
    expect(screen.getByText('0.03 µA')).toBeInTheDocument() // Ic
    expect(screen.getByText('10.9702 nH')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(setRows.mock.calls[0][0][0]).toMatchObject({ lj: '10.9702nH' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Cj calculator: two (Jc, C/A) points, linear in Jc, times the area; inputs are remembered', () => {
    localStorage.clear()
    const setRows = vi.fn()
    render(<JunctionPanel wires={[WIRE]} points={[POINT]} layers={[1]} onChange={() => {}} onHighlight={() => {}}
      rows={[{ key: 'jj/JJ1', lj: '10nH', cj: '0fF', rj: '' }]} setRows={setRows} />)
    fireEvent.click(screen.getByRole('button', { name: 'JJ1 Cj calculator' }))
    const set = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
    set('Length (µm)', '0.2')
    set('Width (µm)', '0.15')
    set('Jc (µA/µm²)', '2')
    set('Point 1: Jc (µA/µm²)', '1')
    set('Point 1: C/A (fF/µm²)', '50')
    set('Point 2: Jc (µA/µm²)', '3')
    set('Point 2: C/A (fF/µm²)', '70')
    expect(screen.getByText('60 fF/µm²')).toBeInTheDocument()
    expect(screen.getByText('1.8 fF')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(setRows.mock.calls[0][0][0]).toMatchObject({ cj: '1.8fF' })
    // Reopened (e.g. the Lj one): the size and Jc are still there.
    fireEvent.click(screen.getByRole('button', { name: 'JJ1 Lj calculator' }))
    expect(screen.getByLabelText('Length (µm)')).toHaveValue(0.2)
    expect(screen.getByLabelText('Jc (µA/µm²)')).toHaveValue(2)
  })
})
