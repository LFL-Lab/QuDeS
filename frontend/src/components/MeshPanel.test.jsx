import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeshPanel from './MeshPanel.jsx'

const RULE = {
  id: 'm1', name: 'mesh1', label: 'Q1', shapes: [['Q1', 'cross']], length_um: 6.667, length_edited: false,
  feature_um: 20, band: true, band_um: 10, band_mesh_um: null,
}

function renderPanel(props = {}) {
  const onChange = vi.fn()
  render(<MeshPanel rules={[RULE]} onChange={onChange} onHighlight={() => {}} {...props} />)
  return { onChange }
}

describe('MeshPanel', () => {
  it('shows the mesh length locked until Edit is pressed', () => {
    const { onChange } = renderPanel()
    const locked = screen.getByLabelText('Mesh length')
    expect(locked).toHaveAttribute('readonly')
    expect(locked).toHaveValue('6.667')
    fireEvent.click(screen.getByRole('button', { name: 'Edit mesh length' }))
    const input = screen.getByLabelText('Mesh length')
    expect(input).not.toHaveAttribute('readonly')
    fireEvent.change(input, { target: { value: '2' } })
    fireEvent.blur(input)
    expect(onChange.mock.calls[0][0][0]).toMatchObject({ length_um: 2, length_edited: true })
  })

  it('band checkbox on by default, width editable, off disables it', () => {
    const { onChange } = renderPanel()
    const band = screen.getByRole('checkbox', { name: /Surrounding band/ })
    expect(band).toBeChecked()
    const width = screen.getByLabelText('Band width')
    fireEvent.change(width, { target: { value: '20' } })
    fireEvent.blur(width)
    expect(onChange.mock.calls[0][0][0].band_steps).toMatchObject([{ width_um: 20, mesh_um: 10 }])
    fireEvent.click(band)
    expect(onChange.mock.calls[1][0][0].band).toBe(false)
  })

  it('band mesh length: locked at band width / 2, follows the width, Edit unlocks it', () => {
    const { onChange } = renderPanel()
    const bandMesh = screen.getByLabelText('Band mesh length')
    expect(bandMesh).toHaveAttribute('readonly')
    expect(bandMesh).toHaveValue('5')
    const width = screen.getByLabelText('Band width')
    fireEvent.change(width, { target: { value: '16' } })
    fireEvent.blur(width)
    expect(onChange.mock.calls[0][0][0].band_steps).toMatchObject([{ width_um: 16, mesh_um: 8, mesh_edited: false }])
    fireEvent.click(screen.getByRole('button', { name: 'Edit band mesh length' }))
    const input = screen.getByLabelText('Band mesh length')
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.blur(input)
    expect(onChange.mock.calls[1][0][0].band_steps).toMatchObject([{ mesh_um: 12, mesh_edited: true }])
  })

  it('an edited band mesh length stays when the width changes and resets to width / 2', () => {
    const onChange = vi.fn()
    render(<MeshPanel rules={[{ ...RULE, band_mesh_um: 12, band_mesh_edited: true }]}
      onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByLabelText('Band mesh length')).toHaveValue('12')
    const width = screen.getByLabelText('Band width')
    fireEvent.change(width, { target: { value: '16' } })
    fireEvent.blur(width)
    expect(onChange.mock.calls[0][0][0].band_steps).toMatchObject([{ width_um: 16, mesh_um: 12, mesh_edited: true }])
    fireEvent.click(screen.getByRole('button', { name: 'Reset band mesh length' }))
    expect(onChange.mock.calls[1][0][0].band_steps).toMatchObject([{ mesh_um: 5, mesh_edited: false }])
  })

  it('an edited length can go back to the proposed one', () => {
    const onChange = vi.fn()
    render(<MeshPanel rules={[{ ...RULE, length_um: 2, length_edited: true }]}
      onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset mesh length' }))
    expect(onChange.mock.calls[0][0][0]).toMatchObject({ length_um: 10, length_edited: false }) // 20 um width / 2
  })

  it('subdivide: one row per width class, each with its own length', () => {
    const onChange = vi.fn()
    const rule = {
      ...RULE, subdivide: true, pieces: [
        { min_width_um: 0, length_um: 5, length_edited: false, feature_um: 10 },
        { min_width_um: 40, length_um: 20, length_edited: false },
        { min_width_um: 120, length_um: 60, length_edited: false },
      ],
    }
    render(<MeshPanel rules={[rule]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByRole('checkbox', { name: 'Subdivide by width' })).toBeChecked()
    expect(screen.getByLabelText('Piece 0 mesh length')).toHaveValue('5')
    expect(screen.getByLabelText('Piece 2 mesh length')).toHaveValue('60')
    // A new width for a class keeps its length at width / 2 (not edited).
    const w = screen.getByLabelText('Piece 1 width')
    fireEvent.change(w, { target: { value: '50' } })
    fireEvent.blur(w)
    expect(onChange.mock.calls[0][0][0].pieces[1]).toMatchObject({ min_width_um: 50, length_um: 25 })
    fireEvent.click(screen.getByRole('button', { name: 'Remove piece 2' }))
    expect(onChange.mock.calls[1][0][0].pieces).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /Add a wider width class/ }))
    expect(onChange.mock.calls[2][0][0].pieces[3]).toMatchObject({ min_width_um: 240, length_um: 120 })
  })

  it('switching subdivide on is sent to the backend (which proposes the classes)', () => {
    const { onChange } = renderPanel()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Subdivide by width' }))
    expect(onChange.mock.calls[0][0][0].subdivide).toBe(true)
  })

  it('Draw cut lines toggles the cut tool for that rule only', () => {
    const onChange = vi.fn()
    const onToggleCut = vi.fn()
    render(<MeshPanel rules={[RULE]} onChange={onChange} onHighlight={() => {}}
      onToggleCut={onToggleCut} />)
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    expect(onToggleCut).toHaveBeenCalledWith('m1')
    expect(onChange).not.toHaveBeenCalled() // does not touch Subdivide or anything else
  })

  it('regions after cuts: override a length, reset it, undo / clear cuts', () => {
    const onChange = vi.fn()
    const rule = {
      ...RULE, cuts: [[[0, 0], [1, 0]]], overrides: [],
      pieces_preview: [
        { polygons: [], mesh_um: 6.667, k: 0, at: [0.5, -0.5], overridden: false, override: null, class_mesh_um: 6.667, area_um2: 100 },
        { polygons: [], mesh_um: 6.667, k: 0, at: [0.5, 0.5], overridden: false, override: null, class_mesh_um: 6.667, area_um2: 120 },
      ],
    }
    const { rerender } = render(<MeshPanel rules={[rule]} onChange={onChange}
      onHighlight={() => {}} cutting="m1" />)
    expect(screen.getByRole('button', { name: /Done drawing/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Edit region 2 mesh length' }))
    const input = screen.getByLabelText('Region 2 mesh length')
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.blur(input)
    expect(onChange.mock.calls[0][0][0].overrides).toEqual([{ at: [0.5, 0.5], length_um: 12 }])
    const overridden = {
      ...rule, overrides: [{ at: [0.5, 0.5], length_um: 12 }],
      pieces_preview: [rule.pieces_preview[0], { ...rule.pieces_preview[1], mesh_um: 12, overridden: true, override: 0 }],
    }
    rerender(<MeshPanel rules={[overridden]} onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset region 2 mesh length' }))
    expect(onChange.mock.calls[1][0][0].overrides).toEqual([])
    // Remove one cut: the others (none here) and the overrides stay.
    fireEvent.click(screen.getByRole('button', { name: 'Remove cut 1' }))
    expect(onChange.mock.calls[2][0][0]).toMatchObject({ cuts: [], overrides: [{ at: [0.5, 0.5], length_um: 12 }] })
  })

  it('removes the chosen cut only; clear all drops every cut and the overrides', () => {
    const onChange = vi.fn()
    const onHighlight = vi.fn()
    const cuts = [[[0, 0], [1, 0]], [[0, 1], [1, 1]], [[0, 2], [1, 2]]]
    render(<MeshPanel rules={[{ ...RULE, cuts, overrides: [{ at: [0, 0.5], length_um: 9 }] }]}
      onChange={onChange} onHighlight={onHighlight} />)
    fireEvent.mouseEnter(screen.getByText('cut 2'))
    expect(onHighlight).toHaveBeenLastCalledWith('m1~1')
    fireEvent.click(screen.getByRole('button', { name: 'Remove cut 2' }))
    expect(onChange.mock.calls[0][0][0].cuts).toEqual([cuts[0], cuts[2]])
    fireEvent.click(screen.getByRole('button', { name: 'clear all' }))
    expect(onChange.mock.calls[1][0][0]).toMatchObject({ cuts: [], overrides: [] })
  })

  it('clicking an entry pins its highlight; clicking again or on its inputs does not', () => {
    const onSelect = vi.fn()
    const { rerender } = render(<MeshPanel rules={[RULE]} onChange={() => {}}
      onHighlight={() => {}} onSelect={onSelect} />)
    const row = screen.getByText('Q1').closest('tr')
    fireEvent.click(row)
    expect(onSelect).toHaveBeenLastCalledWith('m1')
    fireEvent.click(screen.getByLabelText('Band width'))
    expect(onSelect).toHaveBeenCalledTimes(1)
    rerender(<MeshPanel rules={[RULE]} onChange={() => {}} onHighlight={() => {}}
      selected="m1" onSelect={onSelect} />)
    expect(row).toHaveClass('selected')
    expect(row).toHaveClass('highlight') // no hover: the pinned one shows
    fireEvent.click(row)
    expect(onSelect).toHaveBeenLastCalledWith(null)
  })

  it('a gap rule: one locked length (gap width / 2), no band; it has cut lines', () => {
    const onChange = vi.fn()
    const gap = { id: 'g1', name: 'mesh2', kind: 'gap', label: 'gap: Q1 · cut', shapes: [['Q1', 'cut']],
      length_um: 3, length_edited: false, feature_um: 6, band: false, band_um: 10 }
    render(<MeshPanel rules={[gap]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByText('gap: Q1 · cut')).toBeInTheDocument()
    expect(screen.getByLabelText('Gap mesh length')).toHaveValue('3')
    expect(screen.getByText('6 µm gap ÷ 2')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Surrounding band/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Draw cut lines/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit gap mesh length' }))
    const input = screen.getByLabelText('Gap mesh length')
    fireEvent.change(input, { target: { value: '1.5' } })
    fireEvent.blur(input)
    expect(onChange.mock.calls[0][0][0]).toMatchObject({ length_um: 1.5, length_edited: true })
  })
})

describe('cut lines on a gap rule', () => {
  const REGIONS = [
    { polygons: [], mesh_um: 3, k: 0, at: [-0.06, 0], overridden: false, override: null, class_mesh_um: 3, area_um2: 4800 },
    { polygons: [], mesh_um: 1, k: 0, at: [0.06, 0], overridden: true, override: 0, class_mesh_um: 3, area_um2: 4800 },
  ]
  const gap = { id: 'g1', name: 'mesh2', kind: 'gap', label: 'gap: Q1', shapes: [['Q1', 'cut']], length_um: 3,
    length_edited: false, feature_um: 6, band: false, band_um: 10, cuts: [[[0, -0.1], [0, 0.1]]],
    overrides: [{ at: [0.06, 0], length_um: 1 }], pieces_preview: REGIONS }

  it('Draw cut lines asks the page to draw for this rule; each cut is listed and can be removed', () => {
    const onToggleCut = vi.fn()
    const onChange = vi.fn()
    render(<MeshPanel rules={[gap]} onChange={onChange} onHighlight={() => {}} onToggleCut={onToggleCut} />)
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    expect(onToggleCut).toHaveBeenCalledWith('g1')
    fireEvent.click(screen.getByRole('button', { name: 'Remove cut 1' }))
    expect(onChange.mock.calls[0][0][0].cuts).toEqual([])
  })

  it('lists the regions the cuts make, each with its own length (the gap length unless set)', () => {
    const onChange = vi.fn()
    render(<MeshPanel rules={[gap]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByLabelText('Region 1 mesh length')).toHaveValue('3')
    expect(screen.getByLabelText('Region 2 mesh length')).toHaveValue('1')
    expect(screen.getByText("the gap's length")).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit region 1 mesh length' }))
    const r1 = screen.getByLabelText('Region 1 mesh length')
    fireEvent.change(r1, { target: { value: '2' } })
    fireEvent.blur(r1)
    expect(onChange.mock.calls[0][0][0].overrides).toEqual([{ at: [0.06, 0], length_um: 1 }, { at: [-0.06, 0], length_um: 2 }])
  })
})

describe('a gradient band (several divisions)', () => {
  const STEPS = [
    { width_um: 10, mesh_um: 5, mesh_edited: false, from_um: 0, to_um: 10 },
    { width_um: 20, mesh_um: 15, mesh_edited: false, from_um: 10, to_um: 30 },
    { width_um: 40, mesh_um: 7, mesh_edited: true, from_um: 30, to_um: 70 },
  ]
  const GRADIENT = { ...RULE, band_um: 70, band_steps: STEPS }
  const last = (onChange) => onChange.mock.calls.at(-1)[0][0].band_steps

  function renderGradient(rule = GRADIENT) {
    const onChange = vi.fn()
    const onHighlight = vi.fn()
    render(<MeshPanel rules={[rule]} onChange={onChange} onHighlight={onHighlight} />)
    return { onChange, onHighlight }
  }

  it('a rule with one band shows its width and mesh length, and 1 division', () => {
    renderGradient({ ...RULE, band_steps: undefined })
    expect(screen.getByLabelText('Band width')).toHaveValue(10)
    expect(screen.getByLabelText('Band mesh length')).toHaveValue('5')
    expect(screen.getByLabelText('Band divisions')).toHaveValue(1)
    expect(screen.queryByLabelText('Division 1 width')).toBeNull()
  })

  it('shows one row per division with its width and its own mesh length, and the total width', () => {
    renderGradient()
    expect(screen.getByLabelText('Band width')).toHaveTextContent('70')
    expect(screen.getByText('per division ↓')).toBeInTheDocument()
    expect(screen.getByLabelText('Band divisions')).toHaveValue(3)
    expect([1, 2, 3].map((k) => screen.getByLabelText(`Division ${k} width`).value)).toEqual(['10', '20', '40'])
    expect([1, 2, 3].map((k) => screen.getByLabelText(`Division ${k} mesh length`).value)).toEqual(['5', '15', '7'])
    expect(screen.getByLabelText('Division 3 mesh length')).toHaveAttribute('readonly')
    expect(screen.getByText('µm (30–70)')).toBeInTheDocument()
  })

  it('going from one division to three adds divisions as wide as the last with growing automatic lengths', () => {
    const { onChange } = renderGradient({ ...RULE, band_steps: undefined })
    const n = screen.getByLabelText('Band divisions')
    fireEvent.change(n, { target: { value: '3' } })
    fireEvent.blur(n)
    expect(last(onChange)).toMatchObject([
      { width_um: 10, mesh_um: 5 }, { width_um: 10, mesh_um: 10, from_um: 10, to_um: 20 }, { width_um: 10, mesh_um: 15, to_um: 30 },
    ])
  })

  it('fewer divisions drops the outer ones', () => {
    const { onChange } = renderGradient()
    const n = screen.getByLabelText('Band divisions')
    fireEvent.change(n, { target: { value: '2' } })
    fireEvent.blur(n)
    expect(last(onChange).map((s) => s.width_um)).toEqual([10, 20])
  })

  it('changing a width moves the automatic lengths after it, not an edited one', () => {
    const { onChange } = renderGradient()
    const w = screen.getByLabelText('Division 1 width')
    fireEvent.change(w, { target: { value: '20' } })
    fireEvent.blur(w)
    expect(last(onChange).map((s) => [s.width_um, s.mesh_um, s.from_um, s.to_um])).toEqual([[20, 10, 0, 20], [20, 20, 20, 40], [40, 7, 40, 80]])
  })

  it('a division\'s mesh length is edited and reset on its own', () => {
    const { onChange } = renderGradient()
    fireEvent.click(screen.getByRole('button', { name: 'Edit division 2 mesh length' }))
    const input = screen.getByLabelText('Division 2 mesh length')
    fireEvent.change(input, { target: { value: '9' } })
    fireEvent.blur(input)
    expect(last(onChange)[1]).toMatchObject({ mesh_um: 9, mesh_edited: true })
    fireEvent.click(screen.getByRole('button', { name: 'Reset division 3 mesh length' }))
    expect(last(onChange)[2]).toMatchObject({ mesh_um: 35, mesh_edited: false }) // far edge 70 / 2
  })

  it('removes a division but never the first', () => {
    const { onChange } = renderGradient()
    expect(screen.queryByRole('button', { name: 'Remove division 1' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove division 2' }))
    expect(last(onChange).map((s) => [s.width_um, s.from_um, s.to_um])).toEqual([[10, 0, 10], [40, 10, 50]])
  })

  it('hovering a division highlights it in the viewer; the band checkbox disables all of it', () => {
    const { onHighlight } = renderGradient()
    fireEvent.mouseEnter(screen.getByLabelText('Division 2 width').closest('tr'))
    expect(onHighlight).toHaveBeenLastCalledWith('m1>1')
    cleanup()
    renderGradient({ ...GRADIENT, band: false })
    expect(screen.queryByLabelText('Division 1 width')).toBeNull() // no rows without a band
    expect(screen.getByLabelText('Band divisions')).toBeDisabled()
  })
})

describe('band extension: one per join with another component', () => {
  const JOINS = [
    { at: [0, 0], line: [[-0.005, 0], [0.005, 0]], extend_um: 0, own: false },
    { at: [0, 0.1], line: [[-0.005, 0.1], [0.005, 0.1]], extend_um: 12, own: true },
  ]
  const WITH_JOINS = { ...RULE, band_joins: JOINS, band_extends: [{ at: [0, 0.1], extend_um: 12 }] }
  const lastExtends = (onChange) => onChange.mock.calls.at(-1)[0][0].band_extends

  function renderJoins(rule = WITH_JOINS) {
    const onChange = vi.fn()
    const onHighlight = vi.fn()
    render(<MeshPanel rules={[rule]} onChange={onChange} onHighlight={onHighlight} />)
    return { onChange, onHighlight }
  }

  it('lists a row for each join with its own extension (0 unless set), in um', () => {
    renderJoins()
    expect(screen.getByLabelText('Join 1 extension')).toHaveValue(0)
    expect(screen.getByLabelText('Join 2 extension')).toHaveValue(12)
    expect(screen.getAllByText('µm past this join')).toHaveLength(2)
    expect(screen.getByText('at (0, 0.1)')).toBeInTheDocument()
    expect(screen.queryByLabelText('Band extension')).toBeNull() // there is no single value for all of them
  })

  it('a rule whose metal joins nothing has no join rows', () => {
    renderJoins({ ...RULE, band_joins: [] })
    expect(screen.queryByLabelText('Join 1 extension')).toBeNull()
    cleanup()
    renderJoins({ ...RULE, band_joins: undefined }) // a rule saved without band_joins
    expect(screen.queryByLabelText('Join 1 extension')).toBeNull()
  })

  it('changing one join sends the values of all of them, only that one changed', () => {
    const { onChange } = renderJoins()
    const one = screen.getByLabelText('Join 1 extension')
    fireEvent.change(one, { target: { value: '25' } })
    fireEvent.blur(one)
    expect(lastExtends(onChange)).toEqual([{ at: [0, 0], extend_um: 25, merge: false }, { at: [0, 0.1], extend_um: 12, merge: false }])
    const two = screen.getByLabelText('Join 2 extension')
    fireEvent.change(two, { target: { value: '0' } }) // back to stopping at the join
    fireEvent.blur(two)
    expect(lastExtends(onChange)).toEqual([{ at: [0, 0], extend_um: 0, merge: false }, { at: [0, 0.1], extend_um: 0, merge: false }])
  })

  it('refuses a negative length, and the rows are off with the band', () => {
    const { onChange } = renderJoins()
    const one = screen.getByLabelText('Join 1 extension')
    fireEvent.change(one, { target: { value: '-3' } })
    fireEvent.blur(one)
    expect(onChange).not.toHaveBeenCalled()
    expect(one).toHaveValue(0)
    cleanup()
    renderJoins({ ...WITH_JOINS, band: false })
    expect(screen.queryByLabelText('Join 1 extension')).toBeNull() // no band: nothing to extend
  })

  it('hovering a join row highlights that join in the viewer', () => {
    const { onHighlight } = renderJoins()
    fireEvent.mouseEnter(screen.getByLabelText('Join 2 extension').closest('tr'))
    expect(onHighlight).toHaveBeenLastCalledWith('m1^1')
    fireEvent.mouseLeave(screen.getByLabelText('Join 2 extension').closest('tr'))
    expect(onHighlight).toHaveBeenLastCalledWith(null)
  })
})

describe('an automatic band (a linear or quadratic gradient)', () => {
  const STEPS = [
    { width_um: 10, mesh_um: 2, mesh_edited: true, from_um: 0, to_um: 10 },
    { width_um: 20, mesh_um: 8, mesh_edited: true, from_um: 10, to_um: 30 },
  ]
  const AUTO = { profile: 'linear', min_um: 1, max_um: 4, divisions: 4, elements: 2 }
  const last = (onChange) => onChange.mock.calls.at(-1)[0][0]
  function renderBand(rule) {
    const onChange = vi.fn()
    render(<MeshPanel rules={[rule]} onChange={onChange} onHighlight={() => {}} />)
    return onChange
  }

  it('switching a band to automatic starts from its finest and coarsest mesh, at least 4 divisions, 2 elements across', () => {
    const onChange = renderBand({ ...RULE, band_um: 30, band_steps: STEPS })
    expect(screen.getByLabelText('Band mode')).toHaveValue('manual')
    fireEvent.change(screen.getByLabelText('Band mode'), { target: { value: 'auto' } })
    expect(last(onChange).band_auto).toEqual({ profile: 'linear', min_um: 2, max_um: 8, divisions: 4, elements: 2 })
  })

  it('automatic: the user sets the gradient, min and max sizes, divisions and elements across; widths follow the sizes', () => {
    const onChange = renderBand({ ...RULE, band_auto: AUTO })
    expect(screen.getByLabelText('Band mode')).toHaveValue('auto')
    expect(screen.getByLabelText('Band gradient')).toHaveValue('linear')
    expect(screen.getByLabelText('Band divisions')).toHaveValue(4)
    expect(screen.getByLabelText('Band elements across')).toHaveValue(2)
    expect(screen.getByLabelText('Band min mesh size')).toHaveValue(1)
    expect(screen.getByLabelText('Band max mesh size')).toHaveValue(4)
    // meshed 1, 2, 3, 4 um, each strip two of its elements wide: 2, 4, 6, 8 um, 20 um in all - shown, not inputs
    expect([1, 2, 3, 4].map((k) => screen.getByLabelText(`Division ${k} mesh length`).textContent)).toEqual(['1', '2', '3', '4'])
    expect([1, 2, 3, 4].map((k) => screen.getByLabelText(`Division ${k} width`).textContent)).toEqual(['2', '4', '6', '8'])
    expect(screen.getByLabelText('Band width')).toHaveTextContent('20')
    const across = screen.getByLabelText('Band elements across')
    fireEvent.change(across, { target: { value: '3' } })
    fireEvent.blur(across)
    expect(last(onChange).band_auto).toEqual({ ...AUTO, elements: 3 })
    expect(screen.queryByRole('button', { name: /Remove division/ })).toBeNull()
    fireEvent.change(screen.getByLabelText('Band gradient'), { target: { value: 'quadratic' } })
    expect(last(onChange).band_auto).toEqual({ ...AUTO, profile: 'quadratic' })
    const max = screen.getByLabelText('Band max mesh size')
    fireEvent.change(max, { target: { value: '9' } })
    fireEvent.blur(max)
    expect(last(onChange).band_auto).toEqual({ ...AUTO, max_um: 9 })
    const n = screen.getByLabelText('Band divisions')
    fireEvent.change(n, { target: { value: '6' } })
    fireEvent.blur(n)
    expect(last(onChange).band_auto).toEqual({ ...AUTO, divisions: 6 })
  })

  it('a quadratic gradient grows as the square of the distance', () => {
    renderBand({ ...RULE, band_auto: { ...AUTO, profile: 'quadratic', min_um: 1, max_um: 10 } })
    // t = 0, 1/3, 2/3, 1 -> 1 + 9 t^2
    expect([1, 2, 3, 4].map((k) => Number(screen.getByLabelText(`Division ${k} mesh length`).textContent)))
      .toEqual([1, 2, 5, 10])
  })

  it('back to manual keeps the divisions the gradient made, now editable', () => {
    const onChange = renderBand({ ...RULE, band_auto: AUTO })
    fireEvent.change(screen.getByLabelText('Band mode'), { target: { value: 'manual' } })
    const patch = last(onChange)
    expect(patch.band_auto).toBeNull()
    expect(patch.band_steps.map((s) => [s.width_um, s.mesh_um, s.mesh_edited])).toEqual([[2, 1, true], [4, 2, true], [6, 3, true], [8, 4, true]])
  })
})

describe('a band inside the metal (along its edge)', () => {
  const last = (onChange) => onChange.mock.calls.at(-1)[0][0]
  const STEPS = [
    { width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 },
    { width_um: 10, mesh_um: 3, mesh_edited: true, from_um: 5, to_um: 15 },
  ]
  function renderRule(rule) {
    const onChange = vi.fn()
    render(<MeshPanel rules={[rule]} onChange={onChange} onHighlight={() => {}} />)
    return onChange
  }

  it('is off by default (the metal at its one length); ticking it turns it on', () => {
    const onChange = renderRule({ ...RULE, metal_band_steps: [STEPS[0]] })
    const box = screen.getByRole('checkbox', { name: 'Band inside the metal' })
    expect(box).not.toBeChecked()
    expect(screen.queryByLabelText('Metal band mode')).toBeNull()
    expect(screen.queryByLabelText('Metal division 1 width')).toBeNull()
    fireEvent.click(box)
    expect(last(onChange).metal_band).toBe(true)
  })

  it('manual: one row per division inward from the edge, each with its width and mesh length; the reach is shown', () => {
    const onChange = renderRule({ ...RULE, metal_band: true, metal_band_steps: STEPS })
    expect(screen.getByLabelText('Metal band mode')).toHaveValue('manual')
    expect(screen.getByLabelText('Metal band divisions')).toHaveValue(2)
    expect(screen.getByText(/15 µm in from the edge/)).toBeInTheDocument()
    expect([1, 2].map((k) => screen.getByLabelText(`Metal division ${k} width`).value)).toEqual(['5', '10'])
    const w = screen.getByLabelText('Metal division 2 width')
    fireEvent.change(w, { target: { value: '8' } })
    fireEvent.blur(w)
    expect(last(onChange).metal_band_steps.map((s) => s.width_um)).toEqual([5, 8])
    // the ground band's own controls are separate
    expect(screen.getByLabelText('Band mode')).toBeInTheDocument()
  })

  it('automatic: gradient, min / max size, divisions, elements across - the divisions follow, as for the ground band', () => {
    const auto = { profile: 'linear', min_um: 1, max_um: 3, divisions: 3, elements: 2 }
    const onChange = renderRule({ ...RULE, metal_band: true, metal_band_auto: auto })
    expect(screen.getByLabelText('Metal band mode')).toHaveValue('auto')
    expect([1, 2, 3].map((k) => screen.getByLabelText(`Metal division ${k} mesh length`).textContent)).toEqual(['1', '2', '3'])
    expect([1, 2, 3].map((k) => screen.getByLabelText(`Metal division ${k} width`).textContent)).toEqual(['2', '4', '6'])
    fireEvent.change(screen.getByLabelText('Metal band gradient'), { target: { value: 'quadratic' } })
    expect(last(onChange).metal_band_auto).toEqual({ ...auto, profile: 'quadratic' })
    fireEvent.change(screen.getByLabelText('Metal band mode'), { target: { value: 'manual' } })
    expect(last(onChange)).toMatchObject({ metal_band_auto: null })
    expect(last(onChange).metal_band_steps.map((s) => [s.width_um, s.mesh_um])).toEqual([[2, 1], [4, 2], [6, 3]])
  })
})

describe('band clashes', () => {
  it('a rule with warnings shows them in red under it, and the list says how many rules clash', () => {
    const warned = { ...RULE, id: 'm1', name: 'mesh1', warnings: ['Its ground band overlaps the ground band of Q2 (120 um2) - the finer mesh wins there.'] }
    const fine = { ...RULE, id: 'm2', name: 'mesh2', label: 'Q2', warnings: [] }
    render(<MeshPanel rules={[warned, fine]} onChange={() => {}} onHighlight={() => {}} />)
    const notes = screen.getAllByRole('alert')
    expect(notes.map((n) => n.textContent)).toEqual(['Its ground band overlaps the ground band of Q2 (120 um2) - the finer mesh wins there.'])
    expect(notes[0]).toHaveClass('mesh-warning')
    expect(screen.getByText(/1 rule has a band that clashes/)).toBeInTheDocument()
  })

  it('no warnings: no red notes', () => {
    render(<MeshPanel rules={[{ ...RULE, warnings: [] }]} onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/clashes/)).toBeNull()
  })
})

describe('the band inside the metal per cut region, and edges left out', () => {
  const last = (onChange) => onChange.mock.calls.at(-1)[0][0]
  const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
  const REGIONS = [
    { polygons: [sq(-0.05, -0.05, 0, 0.05)], mesh_um: 4, k: 0, at: [-0.025, 0], overridden: false, override: null, class_mesh_um: 4, area_um2: 5000 },
    { polygons: [sq(0, -0.05, 0.05, 0.05)], mesh_um: 4, k: 0, at: [0.025, 0], overridden: false, override: null, class_mesh_um: 4, area_um2: 5000 },
  ]
  const CUT = { ...RULE, metal_band: true, metal_band_steps: [{ width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 }],
    cuts: [[[0, -0.1], [0, 0.1]]], overrides: [], pieces_preview: REGIONS, region_bands: [] }
  function renderRule(rule, props = {}) {
    const onChange = vi.fn()
    render(<MeshPanel rules={[rule]} onChange={onChange} onHighlight={() => {}} {...props} />)
    return onChange
  }

  it('each cut region follows the rule by default; it can have none, or its own (starting as a copy of the rule\'s)', () => {
    const onChange = renderRule(CUT)
    expect(screen.getByLabelText('Region 1 band inside the metal')).toHaveValue('rule')
    fireEvent.change(screen.getByLabelText('Region 2 band inside the metal'), { target: { value: 'own' } })
    expect(last(onChange).region_bands).toEqual([{ at: [0.025, 0], mode: 'own', metal_band_steps: [{ width_um: 5, mesh_um: 1, mesh_edited: true }] }])
    fireEvent.change(screen.getByLabelText('Region 1 band inside the metal'), { target: { value: 'off' } })
    expect(last(onChange).region_bands).toEqual([{ at: [-0.025, 0], mode: 'off' }])
  })

  it('a region with its own band shows its controls and divisions; back to "as the rule" drops its entry', () => {
    const own = { at: [0.03, 0.01], mode: 'own', metal_band_auto: null,
      metal_band_steps: [{ width_um: 10, mesh_um: 2, mesh_edited: true, from_um: 0, to_um: 10 }] }
    const onChange = renderRule({ ...CUT, region_bands: [own] })
    expect(screen.getByLabelText('Region 2 band inside the metal')).toHaveValue('own') // found by the point it holds
    expect(screen.getByLabelText('Region 2 band mode')).toHaveValue('manual')
    expect(screen.getByLabelText('Region 2 division 1 width')).toHaveValue(10)
    fireEvent.change(screen.getByLabelText('Region 2 band mode'), { target: { value: 'auto' } })
    expect(last(onChange).region_bands[0].metal_band_auto).toMatchObject({ profile: 'linear', divisions: 2 })
    fireEvent.change(screen.getByLabelText('Region 2 band inside the metal'), { target: { value: 'rule' } })
    expect(last(onChange).region_bands).toEqual([])
  })

  it('edges left out: a button to pick them in the viewer, their count, and put all back', () => {
    const onTogglePickEdges = vi.fn()
    const onChange = renderRule({ ...CUT, metal_band_exclude: [[[-0.05, -0.05], [-0.05, 0.05]]] }, { onTogglePickEdges })
    expect(screen.getByText('1 edge left out')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pick edges to leave out' }))
    expect(onTogglePickEdges).toHaveBeenCalledWith('m1')
    fireEvent.click(screen.getByRole('button', { name: 'put all back' }))
    expect(last(onChange).metal_band_exclude).toEqual([])
  })
})

describe('making the bands continuous at a join', () => {
  const last = (onChange) => onChange.mock.calls.at(-1)[0]
  const join = { at: [0, 0.5], line: [[-0.005, 0.5], [0.005, 0.5]], extend_um: 0, own: false, neighbors: ['CPW'] }
  const LP = { ...RULE, id: 'm1', name: 'mesh1', label: 'LP', shapes: [['LP', 'taper']], band: true, band_um: 30,
    band_steps: [{ width_um: 10, mesh_um: 5, mesh_edited: false, from_um: 0, to_um: 10 }, { width_um: 20, mesh_um: 15, mesh_edited: false, from_um: 10, to_um: 30 }],
    band_joins: [join] }
  const CPW = { ...RULE, id: 'm2', name: 'mesh2', label: 'CPW', shapes: [['CPW', 'trace']], band: true, band_um: 6,
    band_auto: { profile: 'linear', min_um: 1, max_um: 2, divisions: 2, elements: 2 }, band_joins: [] }

  it('Connect smoothly sets the join to grow through, on this rule and the rule on the other side (its join there)', () => {
    const onChange = vi.fn()
    const cpw = { ...CPW, band_joins: [{ at: [0, 0.4995], line: [[-0.005, 0.4995], [0.005, 0.4995]], extend_um: 0, own: false, neighbors: ['LP'] }] }
    render(<MeshPanel rules={[LP, cpw]} onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Connect smoothly' })[0]) // on LP's join
    const [lp, other] = last(onChange)
    expect(lp.band_extends).toEqual([{ at: [0, 0.5], extend_um: 0, merge: true }])
    expect(other.band_extends).toEqual([{ at: [0, 0.4995], extend_um: 0, merge: true }])
  })

  it('connected: the button says so (pressed), the extension is off, and different divisions are pointed out', () => {
    const onChange = vi.fn()
    render(<MeshPanel rules={[{ ...LP, band_joins: [{ ...join, merge: true }] }, CPW]} onChange={onChange} onHighlight={() => {}} />)
    const btn = screen.getByRole('button', { name: 'Connected smoothly' })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Join 1 extension')).toBeDisabled()
    expect(screen.getByText(/meet edge to edge only with the same divisions/)).toBeInTheDocument()
    fireEvent.click(btn) // back to stopping at the join
    expect(last(onChange)[0].band_extends).toEqual([{ at: [0, 0.5], extend_um: 0, merge: false }])
  })

  it('Match <neighbor>\'s band gives this rule the band of the rule on the other side', () => {
    const onChange = vi.fn()
    render(<MeshPanel rules={[LP, CPW]} onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: "Match CPW's band" }))
    const lp = last(onChange)[0]
    expect(lp.band_auto).toEqual(CPW.band_auto)
    expect(lp.band_steps.map((s) => [s.width_um, s.mesh_um])).toEqual([[2, 1], [4, 2]])
  })

  it('Match keeps the band it had; Undo match gives it back', () => {
    const onChange = vi.fn()
    const { rerender } = render(<MeshPanel rules={[LP, CPW]} onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: "Match CPW's band" }))
    const matched = last(onChange)[0]
    expect(matched.band_matched).toBe('CPW')
    expect(matched.band_before).toEqual({ band: true, band_auto: null,
      band_steps: [{ width_um: 10, mesh_um: 5, mesh_edited: false }, { width_um: 20, mesh_um: 15, mesh_edited: false }] })
    rerender(<MeshPanel rules={[matched, CPW]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByText('Band matched to CPW')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo match' }))
    const back = last(onChange)[0]
    expect(back.band_auto).toBeNull()
    expect(back.band_steps.map((st) => [st.width_um, st.mesh_um])).toEqual([[10, 5], [20, 15]])
    expect(back.band_before).toBeNull()
    expect(back.band_matched).toBeNull()
  })

  it('no rule with a band on the other side: only Connect smoothly', () => {
    render(<MeshPanel rules={[LP]} onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.getByRole('button', { name: 'Connect smoothly' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Match / })).toBeNull()
  })
})

describe('a band inside the gap', () => {
  const GAP = { id: 'g1', name: 'mesh2', kind: 'gap', label: 'gap: Q1', shapes: [['Q1', 'cut']], length_um: 3,
    length_edited: false, feature_um: 20, band: false, band_um: 10, cuts: [], overrides: [],
    metal_band: false, metal_band_steps: [{ width_um: 5, mesh_um: 2.5, mesh_edited: false, from_um: 0, to_um: 5 }] }
  const last = (onChange) => onChange.mock.calls.at(-1)[0][0]

  it('a gap rule offers a band inside the gap (along both its edges), and no band outside', () => {
    const onChange = vi.fn()
    render(<MeshPanel rules={[GAP]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.queryByRole('checkbox', { name: /Surrounding band/ })).toBeNull()
    expect(screen.getByText('Band inside the gap (along its edges)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Band inside the gap' }))
    expect(last(onChange).metal_band).toBe(true)
  })

  it('on: its divisions and controls, edges to leave out, and per cut region the same choice', () => {
    const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
    const regions = [{ polygons: [sq(-0.07, -0.07, 0, 0.07)], mesh_um: 3, k: 0, at: [-0.06, 0], overridden: false, override: null, class_mesh_um: 3, area_um2: 4800 }]
    render(<MeshPanel rules={[{ ...GAP, metal_band: true, cuts: [[[0, -0.1], [0, 0.1]]], pieces_preview: regions }]}
      onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.getByLabelText('Gap band mode')).toHaveValue('manual')
    expect(screen.getByLabelText('Gap division 1 width')).toHaveValue(5)
    expect(screen.getByRole('button', { name: 'Pick edges to leave out' })).toBeInTheDocument()
    expect(screen.getByLabelText('Region 1 band inside the gap')).toHaveValue('rule')
  })
})
