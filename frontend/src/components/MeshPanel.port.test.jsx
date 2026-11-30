import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeshPanel from './MeshPanel.jsx'

// Port mesh rules (kind 'port'), added in Port mode with the toolbar's Fine mesh button:
// a length mesh on the sheet of a wave port, a lumped port or a junction.
// - label ("wave port: W1"), "Port mesh length" LengthEditor; the proposed length is
//   feature_um / 2 with the why-text "<n> µm integration line ÷ 2" (junction: "smaller side ÷ 2").
// - WAVE ports only: checkbox "Mesh only around the CPW" (rule.local, default true) and four
//   margin boxes "Mesh window left|right|above|below" (defaults 6/6/2/2, 0 allowed, negative or
//   empty reverts); hidden when local is off. Lumped / junction rules show "-" there.
// - Delete, hover (onHighlight) and click (onSelect) behave like gap rules.

const WAVE = { id: 'p1', name: 'mesh1', kind: 'port', object_kind: 'wave', label: 'wave port: W1', shapes: [['port', 'w1']],
  length_um: 5, length_edited: false, feature_um: 10 }
const LUMPED = { id: 'p2', name: 'mesh2', kind: 'port', object_kind: 'lumped', label: 'lumped port: L1',
  shapes: [['port', 'l1']], length_um: 2, length_edited: false, feature_um: 4 }
const JJ = { id: 'p3', name: 'mesh3', kind: 'port', object_kind: 'junction', label: 'junction: JJ1',
  shapes: [['jj', 'j1']], length_um: 1, length_edited: false, feature_um: 2 }

function renderPanel(rules = [WAVE], props = {}) {
  const onChange = vi.fn()
  const onHighlight = vi.fn()
  const onSelect = vi.fn()
  const utils = render(<MeshPanel rules={rules} onChange={onChange} onHighlight={onHighlight} onSelect={onSelect} {...props} />)
  return { onChange, onHighlight, onSelect, ...utils }
}
const commit = (el, value) => {
  fireEvent.change(el, { target: { value } })
  fireEvent.blur(el)
}
const lastRule = (onChange) => onChange.mock.calls.at(-1)[0][0]

describe('MeshPanel: wave port rule', () => {
  it('label, locked length with its why-text, no band or cut controls', () => {
    renderPanel()
    expect(screen.getByText('wave port: W1')).toBeInTheDocument()
    expect(screen.getByLabelText('Port mesh length')).toHaveValue('5')
    expect(screen.getByLabelText('Port mesh length')).toHaveAttribute('readonly')
    expect(screen.getByText('10 µm integration line ÷ 2')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Surrounding band/ })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'Subdivide by width' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Draw cut lines/ })).toBeNull()
  })

  it('an edited length is sent with its flag and resets to feature / 2', () => {
    const { onChange, rerender } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Edit port mesh length' }))
    commit(screen.getByLabelText('Port mesh length'), '3')
    expect(lastRule(onChange)).toMatchObject({ length_um: 3, length_edited: true })
    rerender(<MeshPanel rules={[{ ...WAVE, length_um: 3, length_edited: true }]} onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset port mesh length' }))
    expect(lastRule(onChange)).toMatchObject({ length_um: 5, length_edited: false })
  })

  it('"around the CPW" is on by default with the default margins 6 / 6 / 2 / 2', () => {
    renderPanel()
    expect(screen.getByRole('checkbox', { name: 'Mesh only around the CPW' })).toBeChecked()
    expect(screen.getByLabelText('Mesh window left')).toHaveValue(6)
    expect(screen.getByLabelText('Mesh window right')).toHaveValue(6)
    expect(screen.getByLabelText('Mesh window above')).toHaveValue(2)
    expect(screen.getByLabelText('Mesh window below')).toHaveValue(2)
  })

  it('stored margins are shown', () => {
    renderPanel([{ ...WAVE, local: true, left_um: 1, right_um: 2, above_um: 3, below_um: 4 }])
    expect(screen.getByLabelText('Mesh window left')).toHaveValue(1)
    expect(screen.getByLabelText('Mesh window below')).toHaveValue(4)
  })

  it('unchecking it sends {local: false} and hides the window fields', () => {
    const { onChange, rerender } = renderPanel()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mesh only around the CPW' }))
    expect(lastRule(onChange)).toMatchObject({ local: false })
    rerender(<MeshPanel rules={[{ ...WAVE, local: false }]} onChange={onChange} onHighlight={() => {}} />)
    expect(screen.getByRole('checkbox', { name: 'Mesh only around the CPW' })).not.toBeChecked()
    expect(screen.queryByLabelText('Mesh window left')).toBeNull()
    expect(screen.queryByLabelText('Mesh window above')).toBeNull()
  })

  it('a margin commit sends only that margin', () => {
    const { onChange } = renderPanel()
    commit(screen.getByLabelText('Mesh window left'), '3')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(lastRule(onChange)).toMatchObject({ left_um: 3 })
    expect(lastRule(onChange).right_um).toBeUndefined()
    commit(screen.getByLabelText('Mesh window below'), '5')
    expect(lastRule(onChange)).toMatchObject({ below_um: 5 })
  })

  it('a margin of 0 is allowed; negative, empty or unchanged values revert without sending', () => {
    const { onChange } = renderPanel()
    commit(screen.getByLabelText('Mesh window above'), '0')
    expect(lastRule(onChange)).toMatchObject({ above_um: 0 })
    onChange.mockClear()
    const right = screen.getByLabelText('Mesh window right')
    commit(right, '-1')
    expect(right).toHaveValue(6)
    commit(right, '')
    expect(right).toHaveValue(6)
    commit(right, '6')
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('MeshPanel: lumped port and junction rules', () => {
  it('a lumped port rule: integration-line why-text, "-" instead of the CPW window', () => {
    renderPanel([LUMPED])
    expect(screen.getByText('lumped port: L1')).toBeInTheDocument()
    expect(screen.getByLabelText('Port mesh length')).toHaveValue('2')
    expect(screen.getByText('4 µm integration line ÷ 2')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Mesh only around the CPW' })).toBeNull()
    expect(screen.queryByLabelText('Mesh window left')).toBeNull()
    expect(screen.getByText('-')).toBeInTheDocument()
  })

  it('a junction rule: "smaller side ÷ 2" and resets to feature / 2', () => {
    const { onChange, unmount } = renderPanel([JJ])
    expect(screen.getByText('2 µm smaller side ÷ 2')).toBeInTheDocument()
    unmount()
    const r = renderPanel([{ ...JJ, length_um: 0.3, length_edited: true }])
    expect(screen.getByText('junction: JJ1')).toBeInTheDocument()
    expect(screen.getByText('junction: JJ1').title).toBe('jj · j1')
    expect(screen.queryByLabelText('Mesh window left')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reset port mesh length' }))
    expect(lastRule(r.onChange)).toMatchObject({ length_um: 1, length_edited: false })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('without a measured feature size there is no why-text and nothing to reset to', () => {
    renderPanel([{ ...LUMPED, feature_um: null, length_edited: true }])
    expect(screen.queryByText(/÷ 2/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reset port mesh length' })).toBeNull()
  })
})

describe('MeshPanel: port rules - shared behavior', () => {
  it('Delete removes only that rule', () => {
    const { onChange } = renderPanel([WAVE, LUMPED, JJ])
    fireEvent.click(screen.getByRole('button', { name: 'Delete mesh2' }))
    expect(onChange).toHaveBeenCalledWith([WAVE, JJ])
  })

  it('an edit changes only its own rule', () => {
    const { onChange } = renderPanel([WAVE, LUMPED])
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit port mesh length' })[1])
    const box = screen.getAllByLabelText('Port mesh length').find((e) => !e.hasAttribute('readonly'))
    commit(box, '1')
    const rules = onChange.mock.calls[0][0]
    expect(rules[0]).toEqual(WAVE)
    expect(rules[1]).toMatchObject({ length_um: 1, length_edited: true })
  })

  it('hover calls onHighlight(rule id), leaving clears it; click pins via onSelect; inputs do not', () => {
    const { onHighlight, onSelect } = renderPanel([WAVE])
    const row = screen.getByText('wave port: W1').closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('p1')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
    fireEvent.click(row)
    expect(onSelect).toHaveBeenLastCalledWith('p1')
    fireEvent.click(screen.getByLabelText('Mesh window left'))
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('a pinned rule shows as selected and highlighted; clicking again lets go', () => {
    const { onSelect } = renderPanel([WAVE], { selected: 'p1' })
    const row = screen.getByText('wave port: W1').closest('tr')
    expect(row).toHaveClass('selected')
    expect(row).toHaveClass('highlight')
    fireEvent.click(row)
    expect(onSelect).toHaveBeenLastCalledWith(null)
  })

  it('busy: every control is disabled (length edit, CPW checkbox, margins, delete)', () => {
    renderPanel([WAVE, LUMPED, JJ], { busy: true })
    for (const el of screen.getAllByRole('button')) expect(el).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Mesh only around the CPW' })).toBeDisabled()
    for (const side of ['left', 'right', 'above', 'below']) expect(screen.getByLabelText(`Mesh window ${side}`)).toBeDisabled()
  })
})
