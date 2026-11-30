import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeshPanel from './MeshPanel.jsx'

// MeshPanel (Model & GDS tab, "Fine mesh") is controlled: every edit is
// onChange(newRulesArray). Rules are ADDED elsewhere (the viewer toolbar's Fine mesh
// button); the panel has no add button. Rule kinds: metal, gap and port (see
// MeshPanel.port.test.jsx for port rules). The backend proposes lengths (feature_um / 2) and
// the width classes / cut regions (pieces, pieces_preview); the panel shows
// them locked and sends edits with *_edited flags. Adds to MeshPanel.test.jsx.

const RULE = {
  id: 'm1', name: 'mesh1', label: 'Q1', shapes: [['Q1', 'cross']], length_um: 10, length_edited: false,
  feature_um: 20, band: true, band_um: 10, band_mesh_um: null,
}
const GAP = { id: 'g1', name: 'mesh2', kind: 'gap', label: 'gap: Q1', shapes: [['Q1', 'cut'], ['Q1', 'cut2']],
  length_um: 3, length_edited: false, feature_um: 6, band: false, band_um: 10 }
const PIECES = [
  { min_width_um: 0, length_um: 5, length_edited: false, feature_um: 10 },
  { min_width_um: 40, length_um: 20, length_edited: false },
]

function renderPanel(rules = [RULE], props = {}) {
  const onChange = vi.fn()
  const onHighlight = vi.fn()
  const onSelect = vi.fn()
  const utils = render(<MeshPanel rules={rules} onChange={onChange} onHighlight={onHighlight}
    onSelect={onSelect} {...props} />)
  return { onChange, onHighlight, onSelect, ...utils }
}
const commit = (el, value) => {
  fireEvent.change(el, { target: { value } })
  fireEvent.blur(el)
}
const lastRule = (onChange) => onChange.mock.calls.at(-1)[0][0]

describe('MeshPanel: adding rules, empty / busy / error', () => {
  it('has no add button (the Fine mesh button lives in the viewer toolbar); first header is Object', () => {
    renderPanel()
    expect(screen.queryByRole('button', { name: /Fine-mesh selection/ })).toBeNull()
    expect(screen.getAllByRole('columnheader')[0]).toHaveTextContent('Object')
    expect(screen.getByText(/press Fine mesh in the toolbar/)).toBeInTheDocument()
  })

  it('no rules: no table', () => {
    renderPanel([])
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('busy: every control is disabled', () => {
    const { container } = renderPanel([RULE, GAP], { busy: true })
    expect(container).toBeTruthy()
    for (const el of screen.getAllByRole('button')) expect(el).toBeDisabled()
    for (const el of screen.getAllByRole('checkbox')) expect(el).toBeDisabled()
    expect(screen.getByLabelText('Band width')).toBeDisabled()
  })

  it('shows a panel-level error', () => {
    renderPanel([RULE], { error: 'Could not propose the mesh' })
    expect(screen.getByText('Could not propose the mesh')).toHaveClass('shape-error')
  })
})

describe('MeshPanel: a metal rule', () => {
  it('names its shapes: label, count, and the component · element list in the title', () => {
    renderPanel([{ ...RULE, shapes: [['Q1', 'cross'], ['Q1', 'pad']] }])
    expect(screen.getByText('Q1')).toHaveAttribute('title', 'Q1 · cross\nQ1 · pad')
    expect(screen.getByText('2 shapes')).toBeInTheDocument()
  })

  it('one shape is "1 shape"', () => {
    renderPanel()
    expect(screen.getByText('1 shape')).toBeInTheDocument()
  })

  it('the proposed length says where it comes from until edited', () => {
    const { rerender } = renderPanel()
    expect(screen.getByText('20 µm width ÷ 2')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset mesh length' })).toBeNull()
    rerender(<MeshPanel rules={[{ ...RULE, length_um: 3, length_edited: true }]}
      onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.queryByText('20 µm width ÷ 2')).toBeNull()
    expect(screen.getByRole('button', { name: 'Reset mesh length' })).toHaveAttribute('title', 'Back to the proposed 10 µm')
  })

  it('the proposed length is never below 0.5 um', () => {
    const { onChange } = renderPanel([{ ...RULE, feature_um: 0.4, length_um: 2, length_edited: true }])
    fireEvent.click(screen.getByRole('button', { name: 'Reset mesh length' }))
    expect(lastRule(onChange)).toMatchObject({ length_um: 0.5, length_edited: false })
  })

  it('without a measured feature size there is nothing to reset to', () => {
    renderPanel([{ ...RULE, feature_um: null, length_um: 3, length_edited: true }])
    expect(screen.queryByRole('button', { name: 'Reset mesh length' })).toBeNull()
  })

  it('Edit / Lock toggles the length box; zero, negative or unchanged lengths are not sent', () => {
    const { onChange } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Edit mesh length' }))
    const input = screen.getByLabelText('Mesh length')
    for (const v of ['0', '-2', '10', 'abc']) commit(input, v)
    expect(onChange).not.toHaveBeenCalled()
    expect(input).toHaveValue(10)
    fireEvent.click(screen.getByRole('button', { name: 'Lock mesh length' }))
    expect(screen.getByLabelText('Mesh length')).toHaveAttribute('readonly')
  })

  it('Enter commits the length', () => {
    const { onChange } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Edit mesh length' }))
    const input = screen.getByLabelText('Mesh length')
    input.focus()
    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(lastRule(onChange)).toMatchObject({ length_um: 4, length_edited: true })
  })

  it('band off: its width and mesh length are disabled', () => {
    renderPanel([{ ...RULE, band: false }])
    expect(screen.getByRole('checkbox', { name: 'Surrounding band' })).not.toBeChecked()
    expect(screen.getByLabelText('Band width')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit band mesh length' })).toBeDisabled()
  })

  it('band mesh length follows half the band width (min 0.5 um) while not edited', () => {
    renderPanel([{ ...RULE, band_um: 0.6 }])
    expect(screen.getByLabelText('Band mesh length')).toHaveValue('0.5')
    expect(screen.getByText('band width ÷ 2')).toBeInTheDocument()
  })

  it('deleting a rule keeps the others', () => {
    const { onChange } = renderPanel([RULE, GAP])
    fireEvent.click(screen.getByRole('button', { name: 'Delete mesh1' }))
    expect(onChange).toHaveBeenCalledWith([GAP])
  })

  it('an edit changes only its own rule', () => {
    const other = { ...RULE, id: 'm2', name: 'mesh3', label: 'Q2' }
    const { onChange } = renderPanel([RULE, other])
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Surrounding band' })[1])
    const [rules] = onChange.mock.calls[0]
    expect(rules[0]).toBe(RULE)
    expect(rules[1]).toMatchObject({ id: 'm2', band: false })
  })
})

describe('MeshPanel: subdivide by width', () => {
  const SUB = { ...RULE, subdivide: true, pieces: PIECES }

  it('subdivided: the rule\'s own length is replaced by "per part ↓"', () => {
    renderPanel([SUB])
    expect(screen.getByText('per part ↓')).toBeInTheDocument()
    expect(screen.queryByLabelText('Mesh length')).toBeNull()
  })

  it('subdivide ticked but no classes proposed yet: still one length for the rule', () => {
    renderPanel([{ ...RULE, subdivide: true, pieces: [] }])
    expect(screen.getByLabelText('Mesh length')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add a wider width class/ })).toBeNull()
  })

  it('unticking subdivide is sent', () => {
    const { onChange } = renderPanel([SUB])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Subdivide by width' }))
    expect(lastRule(onChange).subdivide).toBe(false)
  })

  it('class 0 is the narrowest metal: no width box, no remove, its range up to the next class', () => {
    renderPanel([SUB])
    expect(screen.getByText('narrowest metal')).toBeInTheDocument()
    expect(screen.getByText('(< 40 µm wide)')).toBeInTheDocument()
    expect(screen.queryByLabelText('Piece 0 width')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove piece 0' })).toBeNull()
    expect(screen.getByText('10 µm width ÷ 2')).toBeInTheDocument() // its proposal
    expect(screen.getByText('width ÷ 2')).toBeInTheDocument() // class 1's proposal
  })

  it('class 0 resets to half its measured width; class k to half its minimum width', () => {
    const pieces = [{ ...PIECES[0], length_um: 1, length_edited: true }, { ...PIECES[1], length_um: 3, length_edited: true }]
    const { onChange } = renderPanel([{ ...SUB, pieces }])
    fireEvent.click(screen.getByRole('button', { name: 'Reset piece 0 mesh length' }))
    expect(lastRule(onChange).pieces[0]).toMatchObject({ length_um: 5, length_edited: false })
    fireEvent.click(screen.getByRole('button', { name: 'Reset piece 1 mesh length' }))
    expect(lastRule(onChange).pieces[1]).toMatchObject({ length_um: 20, length_edited: false })
  })

  it('an edited class length is kept when its width changes', () => {
    const pieces = [PIECES[0], { ...PIECES[1], length_um: 3, length_edited: true }]
    const { onChange } = renderPanel([{ ...SUB, pieces }])
    commit(screen.getByLabelText('Piece 1 width'), '60')
    expect(lastRule(onChange).pieces[1]).toMatchObject({ min_width_um: 60, length_um: 3, length_edited: true })
  })

  it('editing a class length marks it edited', () => {
    const { onChange } = renderPanel([SUB])
    fireEvent.click(screen.getByRole('button', { name: 'Edit piece 1 mesh length' }))
    commit(screen.getByLabelText('Piece 1 mesh length'), '7')
    expect(lastRule(onChange).pieces[1]).toMatchObject({ length_um: 7, length_edited: true })
    expect(lastRule(onChange).pieces[0]).toBe(PIECES[0])
  })

  it('adding a class after only the narrowest one: 4 x its width (or 2 x length x 4 without one)', () => {
    const { onChange, rerender } = renderPanel([{ ...SUB, pieces: [PIECES[0]] }])
    fireEvent.click(screen.getByRole('button', { name: /Add a wider width class/ }))
    expect(lastRule(onChange).pieces[1]).toMatchObject({ min_width_um: 40, length_um: 20, length_edited: false })
    const { feature_um: _f, ...noFeature } = PIECES[0] // no feature size, length 0.1 -> 2 x 0.1 x 4 = 0.8, held to at least 1 um
    rerender(<MeshPanel rules={[{ ...SUB, pieces: [{ ...noFeature, length_um: 0.1 }] }]}
      onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Add a wider width class/ }))
    expect(lastRule(onChange).pieces[1]).toMatchObject({ min_width_um: 1, length_um: 0.5 }) // at least 1 um
  })

  it('the widest class shows no upper bound; others show "< next"', () => {
    renderPanel([SUB])
    const row = screen.getByLabelText('Piece 1 width').closest('tr')
    expect(within(row).getByText('µm wide')).toBeInTheDocument()
  })

  it('hovering a class highlights it (rule#k) and also marks its rule row', () => {
    const { onHighlight, rerender } = renderPanel([SUB])
    const piece = screen.getByLabelText('Piece 1 width').closest('tr')
    fireEvent.mouseEnter(piece)
    expect(onHighlight).toHaveBeenLastCalledWith('m1#1')
    rerender(<MeshPanel rules={[SUB]} onChange={() => {}} onHighlight={onHighlight}
      highlight="m1#1" />)
    expect(piece).toHaveClass('highlight')
    expect(screen.getByText('Q1').closest('tr')).toHaveClass('highlight')
  })

  it('clicking a class pins it as rule#k', () => {
    const { onSelect } = renderPanel([SUB])
    fireEvent.click(screen.getByText('narrowest metal'))
    expect(onSelect).toHaveBeenCalledWith('m1#0')
  })
})

describe('MeshPanel: cut lines and regions', () => {
  const REGION = { polygons: [], mesh_um: 10, k: 1, at: [0.5, 0.5], overridden: false, override: null,
    class_mesh_um: 10, area_um2: 123.6 }

  it('regions are only listed once there are cuts', () => {
    const { rerender } = renderPanel([{ ...RULE, cuts: [], pieces_preview: [REGION] }])
    expect(screen.queryByText(/region 1/)).toBeNull()
    rerender(<MeshPanel rules={[{ ...RULE, cuts: [[[0, 0], [1, 0]]], pieces_preview: [REGION] }]}
      onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.getByText('(124 µm²)')).toBeInTheDocument() // area rounded
    expect(screen.getByText('its width class')).toBeInTheDocument()
  })

  it('"clear all" appears only with more than one cut', () => {
    renderPanel([{ ...RULE, cuts: [[[0, 0], [1, 0]]] }])
    expect(screen.queryByRole('button', { name: 'clear all' })).toBeNull()
    expect(screen.getByRole('button', { name: /Draw cut lines/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('leaving a cut chip goes back to highlighting its rule', () => {
    const { onHighlight } = renderPanel([{ ...RULE, cuts: [[[0, 0], [1, 0]]] }])
    const chip = screen.getByText('cut 1')
    // into the rest of the rule row (not out of the row too, which would clear it)
    fireEvent.mouseLeave(chip, { relatedTarget: chip.closest('td') })
    expect(onHighlight).toHaveBeenLastCalledWith('m1')
  })

  it('the highlighted cut chip gets the class', () => {
    renderPanel([{ ...RULE, cuts: [[[0, 0], [1, 0]]] }], { highlight: 'm1~0' })
    expect(screen.getByText('cut 1')).toHaveClass('highlight')
  })

  it('editing an already-overridden region updates that override in place', () => {
    const overrides = [{ at: [0, 0], length_um: 4 }, { at: [0.5, 0.5], length_um: 12 }]
    const region = { ...REGION, mesh_um: 12, overridden: true, override: 1 }
    const { onChange } = renderPanel([{ ...RULE, cuts: [[[0, 0], [1, 0]]], overrides, pieces_preview: [region] }])
    fireEvent.click(screen.getByRole('button', { name: 'Edit region 1 mesh length' }))
    commit(screen.getByLabelText('Region 1 mesh length'), '8')
    expect(lastRule(onChange).overrides).toEqual([{ at: [0, 0], length_um: 4 }, { at: [0.5, 0.5], length_um: 8 }])
  })

  it('a region row hovers / pins as rule@n', () => {
    const { onHighlight, onSelect } = renderPanel([{ ...RULE, cuts: [[[0, 0], [1, 0]]], pieces_preview: [REGION] }])
    const row = screen.getByText('(124 µm²)').closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('m1@0')
    fireEvent.click(row)
    expect(onSelect).toHaveBeenCalledWith('m1@0')
  })
})

describe('MeshPanel: virtual shapes (open-end gaps, junction wire metal)', () => {
  it('an open-end gap rule renders like any gap rule and deletes', () => {
    const open = { ...GAP, id: 'g9', name: 'mesh9', label: 'gap: open end · open1', shapes: [['open end', 'open1']] }
    const { onChange } = renderPanel([open])
    expect(screen.getByText('gap: open end · open1')).toBeInTheDocument()
    expect(screen.getByText('1 gap')).toBeInTheDocument()
    expect(screen.getByText('gap: open end · open1').title).toBe('open end · open1')
    expect(screen.getByLabelText('Gap mesh length')).toHaveValue('3')
    fireEvent.click(screen.getByRole('button', { name: 'Delete mesh9' }))
    expect(onChange).toHaveBeenCalledWith([])
  })

  it('a metal rule on a junction wire has the usual band / subdivide / cut controls', () => {
    const wire = { ...RULE, id: 'm9', name: 'mesh8', label: 'jj · wire1', shapes: [['jj', 'wire1']] }
    renderPanel([wire])
    expect(screen.getByText('jj · wire1').title).toBe('jj · wire1')
    expect(screen.getByText('1 shape')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Subdivide by width' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Surrounding band' })).toBeChecked()
    expect(screen.getByRole('button', { name: /Draw cut lines/ })).toBeInTheDocument()
  })
})

describe('MeshPanel: a gap rule', () => {
  it('counts gaps ("2 gaps") and deletes', () => {
    const { onChange } = renderPanel([GAP])
    expect(screen.getByText('2 gaps')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete mesh2' }))
    expect(onChange).toHaveBeenCalledWith([])
  })

  it('an edited gap length resets to half the gap', () => {
    const { onChange } = renderPanel([{ ...GAP, shapes: [['Q1', 'cut']], length_um: 1, length_edited: true }])
    expect(screen.getByText('1 gap')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset gap mesh length' }))
    expect(lastRule(onChange)).toMatchObject({ length_um: 3, length_edited: false })
  })

  it('hovers, pins and shows as highlighted / selected like a metal rule', () => {
    const { onHighlight, onSelect, rerender } = renderPanel([GAP])
    const row = screen.getByText('gap: Q1').closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('g1')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
    fireEvent.click(row)
    expect(onSelect).toHaveBeenCalledWith('g1')
    rerender(<MeshPanel rules={[GAP]} onChange={() => {}} onHighlight={() => {}} selected="g1" />)
    expect(row).toHaveClass('selected')
    expect(row).toHaveClass('highlight')
  })
})
