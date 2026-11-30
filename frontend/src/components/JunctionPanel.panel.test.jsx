import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import JunctionPanel from './JunctionPanel.jsx'

// JunctionPanel is a controlled view: it never calls the API itself. Geometry
// edits go out as onChange(wires, points) (the whole new arrays), value edits
// as setRows(rows) (the simulation settings' junction rows). These tests cover
// the parts not in JunctionPanel.test, .names.test, .squid.test, .as.test and .circuits.test.

const WIRE = { id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0], [0, 0.1]] }
const WIRE2 = { id: 'w2', name: 'wire2', layer: 2, width_um: 6, points: [[1, 0], [1, 0.1]] }
const POINT = { id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.05], length_um: 2, kind: 'single', lines_user: [null] }
const ROW = { key: 'jj/JJ1', lj: '10nH', cj: '2fF', rj: '' }

function renderPanel(props = {}) {
  const onChange = vi.fn()
  const onHighlight = vi.fn()
  const setRows = vi.fn()
  const onDrawLine = vi.fn()
  const utils = render(
    <JunctionPanel wires={[WIRE]} points={[POINT]} layers={[1]} onChange={onChange} onHighlight={onHighlight}
      onDrawLine={onDrawLine} rows={[ROW]} setRows={setRows} {...props} />,
  )
  return { onChange, onHighlight, setRows, onDrawLine, ...utils }
}
const commit = (el, value) => {
  fireEvent.change(el, { target: { value } })
  fireEvent.blur(el)
}

beforeEach(() => localStorage.clear())

describe('JunctionPanel: hint and empty states', () => {
  it('the hint follows the active Junction sub-tool', () => {
    const { rerender } = renderPanel({ wires: [], points: [] })
    expect(screen.getByText(/Use the Junction tool \(J\)/)).toBeInTheDocument()
    const props = { wires: [], points: [], layers: [1], onChange: () => {}, onHighlight: () => {} }
    rerender(<JunctionPanel {...props} tool="wire" />)
    expect(screen.getByText(/Draw a wire in the viewer/)).toBeInTheDocument()
    rerender(<JunctionPanel {...props} tool="point" />)
    expect(screen.getByText('Click on a wire in the viewer to place a junction point.')).toBeInTheDocument()
    rerender(<JunctionPanel {...props} tool="line" />)
    expect(screen.getByText(/Click the two ends of the integration line/)).toBeInTheDocument()
  })

  it('no wires: no tables at all, only the explanation', () => {
    renderPanel({ wires: [], points: [] })
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByText('Wires')).toBeNull()
    expect(screen.getByText(/Wires are metal \(PEC\) leads/)).toBeInTheDocument()
  })

  it('wires but no junction points: asks for the point tool', () => {
    renderPanel({ points: [] })
    expect(screen.getByText('Wires')).toBeInTheDocument()
    expect(screen.getByText('Use the point tool and click on a wire.')).toBeInTheDocument()
    expect(screen.getAllByRole('table')).toHaveLength(1)
  })

  it('shows an error from the parent (e.g. a failed save)', () => {
    renderPanel({ error: 'Could not save the junctions' })
    expect(screen.getByText('Could not save the junctions')).toHaveClass('shape-error')
  })

  it('busy: a spinner and every control disabled', () => {
    const { container } = renderPanel({ busy: true })
    expect(container.querySelector('.spin')).not.toBeNull()
    for (const el of screen.getAllByRole('textbox')) expect(el).toBeDisabled() // names
    expect(screen.getByRole('button', { name: 'Delete wire1' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete JJ1' })).toBeDisabled()
    expect(screen.getByLabelText('JJ1 type')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Draw the integration line of JJ1' })).toBeDisabled()
    expect(screen.getByLabelText('JJ1 Lj')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'JJ1 Lj calculator' })).toBeDisabled()
  })
})

describe('JunctionPanel: wires table', () => {
  it('a Layer column only when the design has more than one layer; picking one sends a number', () => {
    const { onChange, unmount } = renderPanel({ wires: [WIRE, WIRE2], layers: [1, 2] })
    const layer = screen.getAllByLabelText('Wire layer')[1]
    expect(layer).toHaveValue('2')
    fireEvent.change(layer, { target: { value: '1' } })
    expect(onChange.mock.calls[0][0][1]).toMatchObject({ id: 'w2', layer: 1 })
    expect(onChange.mock.calls[0][1]).toEqual([POINT]) // points untouched
    unmount()
    renderPanel()
    expect(screen.queryByLabelText('Wire layer')).toBeNull()
    expect(screen.queryByText('Layer')).toBeNull()
  })

  it('renames a wire on blur (trimmed); an empty or unchanged name is not sent', () => {
    const { onChange } = renderPanel()
    const name = screen.getByLabelText('Wire name')
    commit(name, '   ')
    expect(onChange).not.toHaveBeenCalled()
    expect(name).toHaveValue('wire1') // reverted
    commit(name, 'wire1')
    expect(onChange).not.toHaveBeenCalled()
    commit(name, '  feed  ')
    expect(onChange.mock.calls[0][0][0].name).toBe('feed')
  })

  it('Enter commits a field (it blurs the input)', () => {
    const { onChange } = renderPanel()
    const width = screen.getByLabelText('Wire width')
    width.focus()
    fireEvent.change(width, { target: { value: '8' } })
    fireEvent.keyDown(width, { key: 'Enter' })
    expect(onChange.mock.calls[0][0][0].width_um).toBe(8)
  })

  it('a non-numeric or unchanged width is reverted, not sent', () => {
    const { onChange } = renderPanel()
    const width = screen.getByLabelText('Wire width')
    commit(width, '')
    expect(width).toHaveValue(3)
    commit(width, '3')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a zero wire width is not saved and the box reverts', () => {
    const { onChange } = renderPanel()
    const width = screen.getByLabelText('Wire width')
    commit(width, '0')
    expect(onChange).not.toHaveBeenCalled()
    expect(width).toHaveValue(3)
  })

  it('hovering a wire row highlights it in the viewer; the highlighted one gets the class', () => {
    const { onHighlight, rerender } = renderPanel()
    const row = screen.getByLabelText('Wire name').closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('w1')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
    rerender(<JunctionPanel wires={[WIRE]} points={[POINT]} layers={[1]} onChange={() => {}} onHighlight={onHighlight}
      highlight="w1" />)
    expect(row).toHaveClass('highlight')
  })
})

describe('JunctionPanel: junctions table', () => {
  it('shows the wire each junction is on (? when it is gone)', () => {
    renderPanel({ points: [POINT, { ...POINT, id: 'p2', name: 'JJ2', wire: 'gone' }] })
    const rows = screen.getAllByLabelText('Junction name').map((el) => el.closest('tr'))
    expect(within(rows[0]).getByText('wire1')).toBeInTheDocument()
    expect(within(rows[1]).getByText('?')).toBeInTheDocument()
  })

  it('renames a junction; deletes only that junction (its wire stays)', () => {
    const { onChange } = renderPanel({ points: [POINT, { ...POINT, id: 'p2', name: 'JJ2' }] })
    commit(screen.getAllByLabelText('Junction name')[1], 'JJ9')
    expect(onChange.mock.calls[0][1][1]).toMatchObject({ id: 'p2', name: 'JJ9' })
    fireEvent.click(screen.getByRole('button', { name: 'Delete JJ1' }))
    const [wires, points] = onChange.mock.calls[1]
    expect(wires).toEqual([WIRE])
    expect(points.map((p) => p.id)).toEqual(['p2'])
  })

  it('the gap length must be positive', () => {
    const { onChange } = renderPanel()
    const gap = screen.getByLabelText('Junction gap length')
    commit(gap, '0.5')
    expect(onChange.mock.calls[0][1][0].length_um).toBe(0.5)
    commit(gap, '0')
    commit(gap, '-1')
    expect(onChange).toHaveBeenCalledTimes(1) // zero and negative are not sent
  })

  it('a missing kind is a single junction: no loop size ("-")', () => {
    const { kind: _k, ...noKind } = POINT
    renderPanel({ points: [noKind] })
    expect(screen.getByLabelText('JJ1 type')).toHaveValue('single')
    expect(screen.queryByLabelText('JJ1 loop width')).toBeNull()
  })

  it('offers the three junction types', () => {
    renderPanel()
    const opts = within(screen.getByLabelText('JJ1 type')).getAllByRole('option').map((o) => o.textContent)
    expect(opts).toEqual(['Single', 'Sym. SQUID', 'Asym. SQUID'])
  })

  it('a SQUID shows its loop as set; edits are sent', () => {
    const squid = { ...POINT, kind: 'squid_sym', loop_w_um: 9, loop_h_um: 12, lines_user: [null, null] }
    const { onChange } = renderPanel({ points: [squid] })
    expect(screen.getByLabelText('JJ1 loop width')).toHaveValue(9)
    expect(screen.getByLabelText('JJ1 loop length')).toHaveValue(12)
    commit(screen.getByLabelText('JJ1 loop width'), '20')
    expect(onChange.mock.calls[0][1][0]).toMatchObject({ loop_w_um: 20 })
    commit(screen.getByLabelText('JJ1 loop length'), '30')
    expect(onChange.mock.calls[1][1][0]).toMatchObject({ loop_h_um: 30 })
  })

  it('a junction made a SQUID waits for its loop size (nothing is filled in), then is sent with it', () => {
    const { onChange } = renderPanel({ points: [POINT] })
    fireEvent.change(screen.getByLabelText('JJ1 type'), { target: { value: 'squid_asym' } })
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByLabelText('JJ1 type')).toHaveValue('squid_asym')
    expect(screen.getByLabelText('JJ1 loop width')).toHaveValue(null)
    expect(screen.getByLabelText('JJ1 loop width')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText("Set the loop's size to make it a SQUID")).toBeInTheDocument()
    commit(screen.getByLabelText('JJ1 loop width'), '9')
    expect(onChange).not.toHaveBeenCalled() // the length is still missing
    commit(screen.getByLabelText('JJ1 loop length'), '12')
    expect(onChange.mock.calls[0][1][0]).toMatchObject({ kind: 'squid_asym', loop_w_um: 9, loop_h_um: 12, lines_user: [] })
  })

  it('the sizes of new wires and junctions are empty and marked until set; each set one is sent', () => {
    const onNewWire = vi.fn()
    renderPanel({ newWire: { width_um: null, length_um: 2 }, onNewWire })
    const width = screen.getByLabelText('Width of new wires')
    expect(width).toHaveValue(null)
    expect(width).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByLabelText('Length of new junctions')).toHaveValue(2)
    expect(screen.getByLabelText('Length of new junctions')).not.toHaveAttribute('aria-invalid')
    commit(width, '1.5')
    expect(onNewWire).toHaveBeenCalledWith({ width_um: 1.5 })
  })

  it('the line being drawn shows "Drawing…" and is pressed; the other arm is not', () => {
    const squid = { ...POINT, kind: 'squid_sym', lines_user: [null, null] }
    renderPanel({ points: [squid], lineFor: { point: 'p1', arm: 1 } })
    const a = screen.getByRole('button', { name: 'Draw the integration line of JJ1 A' })
    const b = screen.getByRole('button', { name: 'Draw the integration line of JJ1 B' })
    expect(a).toHaveAttribute('aria-pressed', 'false')
    expect(b).toHaveAttribute('aria-pressed', 'true')
    expect(b).toHaveTextContent('Drawing…')
    expect(b).toHaveClass('active')
    expect(a).toHaveTextContent('Draw')
  })

  it('resetting a single junction\'s drawn line clears arm 0', () => {
    const { onChange } = renderPanel({ points: [{ ...POINT, lines_user: [[[0, 0], [0, 1]]] }] })
    expect(screen.getByText('drawn')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'auto' }))
    expect(onChange.mock.calls[0][1][0].lines_user).toEqual([null])
  })

  it('a point without lines_user shows the default line and no auto button', () => {
    const { lines_user: _l, ...noLines } = POINT
    renderPanel({ points: [noLines] })
    expect(screen.getByText('pad → ground')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'auto' })).toBeNull() // nothing drawn: no reset
  })

  it('hovering a junction row highlights it; the highlighted one gets the class', () => {
    const { onHighlight, rerender } = renderPanel()
    const row = screen.getByLabelText('Junction name').closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('p1')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
    rerender(<JunctionPanel wires={[WIRE]} points={[POINT]} layers={[1]} onChange={() => {}} onHighlight={onHighlight}
      highlight="p1" />)
    expect(row).toHaveClass('highlight')
  })
})

describe('JunctionPanel: no fine-mesh controls', () => {
  it('meshing a junction is a Fine mesh rule (MeshPanel): the table has no mesh column or controls', () => {
    renderPanel()
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent)
    const jj = within(screen.getByLabelText('JJ1 type').closest('table')).getAllByRole('columnheader')
    expect(jj).toHaveLength(11) // Name Wire Type As Gap Loop Line Lj Cj Rj + delete
    expect(heads.join('|')).not.toMatch(/mesh/i)
    expect(screen.queryByRole('checkbox', { name: /Fine mesh/ })).toBeNull()
    expect(screen.queryByLabelText(/mesh length/i)).toBeNull()
  })
})

describe('JunctionPanel: Lj / Cj / Rj values', () => {
  it('no settings row for a junction yet: its value boxes and calculators are disabled and empty', () => {
    renderPanel({ rows: [] })
    for (const c of ['Lj', 'Cj', 'Rj']) {
      expect(screen.getByLabelText(`JJ1 ${c}`)).toBeDisabled()
      expect(screen.getByLabelText(`JJ1 ${c}`)).toHaveValue(null)
    }
    expect(screen.getByRole('button', { name: 'JJ1 Lj calculator' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'JJ1 Cj calculator' })).toBeDisabled()
  })

  it('stored quantities show in the column units (2000 pH -> 2 nH)', () => {
    renderPanel({ rows: [{ key: 'jj/JJ1', lj: '2000pH', cj: '0.005pF', rj: '1000ohm' }] })
    expect(screen.getByLabelText('JJ1 Lj')).toHaveValue(2)
    expect(screen.getByLabelText('JJ1 Cj')).toHaveValue(5)
    expect(screen.getByLabelText('JJ1 Rj')).toHaveValue(1)
  })

  it('only Lj and Cj have a calculator', () => {
    renderPanel()
    expect(screen.getByRole('button', { name: 'JJ1 Lj calculator' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'JJ1 Cj calculator' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'JJ1 Rj calculator' })).toBeNull()
  })

  it('an edit replaces only that row\'s column, keeping the other rows', () => {
    const other = { key: 'jj/JJ2', lj: '5nH', cj: '1fF', rj: '' }
    const { setRows } = renderPanel({ rows: [ROW, other] })
    commit(screen.getByLabelText('JJ1 Cj'), '3.5')
    expect(setRows).toHaveBeenCalledWith([{ ...ROW, cj: '3.5fF' }, other])
  })

  it('Lj and Rj are optional (empty: no inductor / resistor) and say "none"; clearing Cj reverts', () => {
    const { setRows } = renderPanel({ rows: [{ ...ROW, rj: '8kOhm' }] })
    commit(screen.getByLabelText('JJ1 Rj'), '')
    expect(setRows.mock.calls[0][0][0].rj).toBe('')
    const lj = screen.getByLabelText('JJ1 Lj')
    expect(lj).toHaveAttribute('placeholder', 'none')
    commit(lj, '')
    expect(setRows).toHaveBeenCalledTimes(2)
    expect(setRows.mock.calls[1][0][0].lj).toBe('')
    const cj = screen.getByLabelText('JJ1 Cj')
    commit(cj, '')
    expect(setRows).toHaveBeenCalledTimes(2)
  })

  it('an already-empty Rj left empty sends nothing', () => {
    const { setRows } = renderPanel()
    commit(screen.getByLabelText('JJ1 Rj'), '')
    expect(setRows).not.toHaveBeenCalled()
  })

  it('negative or unchanged values are not sent', () => {
    const { setRows } = renderPanel()
    commit(screen.getByLabelText('JJ1 Lj'), '-1')
    commit(screen.getByLabelText('JJ1 Lj'), '10')
    expect(setRows).not.toHaveBeenCalled()
    expect(screen.getByLabelText('JJ1 Lj')).toHaveValue(10)
  })

  it('a validation error for a value (errors["junctions.<key>.<col>"]) marks that box and gives its message', () => {
    renderPanel({ errors: { 'junctions.jj/JJ1.lj': 'Lj must be > 0' } })
    const cell = screen.getByLabelText('JJ1 Lj').closest('.jj-value')
    expect(cell).toHaveClass('invalid')
    expect(cell).toHaveAttribute('title', 'Lj must be > 0')
    expect(screen.getByLabelText('JJ1 Cj').closest('.jj-value')).not.toHaveClass('invalid')
  })

  it('the asymmetric SQUID calculators apply to their own junction (A or B)', () => {
    const squid = { ...POINT, kind: 'squid_asym', lines_user: [null, null] }
    const rows = [{ key: 'jj/JJ1/a', lj: '8nH', cj: '1fF', rj: '' }, { key: 'jj/JJ1/b', lj: '12nH', cj: '2fF', rj: '' }]
    const { setRows } = renderPanel({ points: [squid], rows })
    fireEvent.click(screen.getByRole('button', { name: 'JJ1 B Lj calculator' }))
    fireEvent.change(screen.getByLabelText('Length (µm)'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Width (µm)'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Jc (µA/µm²)'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Calculate' }))
    expect(setRows.mock.calls[0][0]).toEqual([rows[0], { ...rows[1], lj: '0.3291nH' }])
  })
})
