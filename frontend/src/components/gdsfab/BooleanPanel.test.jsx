import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import BooleanPanel from './BooleanPanel.jsx'

// BooleanPanel (GDS 4 Fab, right side bar) runs a layer boolean over the whole hierarchy below the edited cell.
// Operations: AND, OR, XOR, NOT (two layers A and B), Size (grow / shrink A by an amount in um, negative shrinks) and
// Merge (union of touching shapes of A) - the one-layer operations hide B. The pickers always sit on existing layers:
// A starts on the first layer and B on another one than A (a layer combined with itself is never what is meant).
// The result goes to a target "layer/datatype" (validated as digits/digits; "Use the form 7/0" otherwise), replacing
// what it holds unless "Add to the result layer" is ticked. Run reports
// onRun({a, b (null for one-layer ops), op, target, amount (0 unless Size; a non-number is 0), replace}).

const L = (key, name = '') => ({ key, name })
const LAYERS = [L('1/0', 'M1'), L('2/0', 'M2'), L('7/0')]

function mount(over = {}) {
  const onRun = vi.fn()
  const props = { layers: LAYERS, onRun, busy: false, ...over }
  const r = render(<BooleanPanel {...props} />)
  return { onRun, again: (more) => r.rerender(<BooleanPanel {...props} {...more} />) }
}
const target = (v) => fireEvent.change(screen.getByPlaceholderText('e.g. 7/0'), { target: { value: v } })
const run = () => screen.getByRole('button', { name: 'Run' })

describe('BooleanPanel', () => {
  it('lists the six operations and labels layers with their names', () => {
    mount()
    const ops = [...screen.getByLabelText('Operation').querySelectorAll('option')].map((o) => o.textContent)
    expect(ops).toEqual(['A AND B (overlap)', 'A OR B (union)', 'A XOR B (not shared)', 'A NOT B (A minus B)', 'Size A (grow / shrink)', 'Merge A (union touching)'])
    const a = [...screen.getByLabelText('Layer A').querySelectorAll('option')].map((o) => o.textContent)
    expect(a).toEqual(['1/0 M1', '2/0 M2', '7/0'])
  })

  it('starts with A on the first layer and B on the second', () => {
    mount()
    expect(screen.getByLabelText('Layer A')).toHaveValue('1/0')
    expect(screen.getByLabelText('Layer B')).toHaveValue('2/0')
  })

  it('with a single layer B can only be that layer', () => {
    mount({ layers: [L('15/0')] })
    expect(screen.getByLabelText('Layer B')).toHaveValue('15/0')
  })

  it('keeps the chosen layers when the layer list changes, and moves off a layer that went away', () => {
    const { again } = mount()
    fireEvent.change(screen.getByLabelText('Layer A'), { target: { value: '7/0' } })
    fireEvent.change(screen.getByLabelText('Layer B'), { target: { value: '1/0' } })
    again({ layers: [...LAYERS, L('4/0')] })
    expect(screen.getByLabelText('Layer A')).toHaveValue('7/0')
    expect(screen.getByLabelText('Layer B')).toHaveValue('1/0')
    again({ layers: [L('2/0'), L('7/0')] }) // 1/0 deleted
    expect(screen.getByLabelText('Layer A')).toHaveValue('7/0')
    expect(screen.getByLabelText('Layer B')).toHaveValue('2/0')
  })

  it('the result layer must look like 7/0; a wrong form is pointed out', () => {
    mount()
    expect(run()).toBeDisabled()
    expect(screen.queryByText('Use the form 7/0')).toBeNull() // nothing typed yet: no complaint
    target('10')
    expect(run()).toBeDisabled()
    expect(screen.getByText('Use the form 7/0')).toBeInTheDocument()
    target(' 7/0 ')
    expect(run()).toBeEnabled()
    expect(screen.queryByText('Use the form 7/0')).toBeNull()
  })

  it('NOT of two layers into a target, replacing it by default (the target is trimmed)', () => {
    const { onRun } = mount()
    fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'not' } })
    target(' 7/0 ')
    fireEvent.click(run())
    expect(onRun).toHaveBeenCalledWith({ a: '1/0', b: '2/0', op: 'not', target: '7/0', amount: 0, replace: true })
  })

  it('merge needs only layer A and sends no amount', () => {
    const { onRun } = mount()
    fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'merge' } })
    expect(screen.queryByLabelText('Layer B')).toBeNull()
    expect(screen.queryByLabelText(/Amount/)).toBeNull()
    target('9/1')
    fireEvent.click(run())
    expect(onRun).toHaveBeenCalledWith({ a: '1/0', b: null, op: 'merge', target: '9/1', amount: 0, replace: true })
  })

  it('size starts at 0.5 um, and a value that is not a number is sent as 0', () => {
    const { onRun } = mount()
    fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'size' } })
    expect(screen.getByLabelText(/Amount/)).toHaveValue(0.5)
    target('9/0')
    fireEvent.click(run())
    expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'size', amount: 0.5 }))
    fireEvent.change(screen.getByLabelText(/Amount/), { target: { value: '' } })
    fireEvent.click(run())
    expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ amount: 0 }))
  })

  it('ticking "Add to the result layer" sends replace: false', () => {
    const { onRun } = mount()
    target('9/0')
    fireEvent.click(screen.getByLabelText(/Add to the result layer/))
    fireEvent.click(run())
    expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ replace: false }))
  })

  it('cannot run without layers or while busy; the target list suggests the existing layers', () => {
    mount({ layers: [] })
    target('9/0')
    expect(run()).toBeDisabled()
    document.body.innerHTML = ''
    mount({ busy: true })
    target('9/0')
    expect(run()).toBeDisabled()
    expect([...document.querySelectorAll('#gf-target-layers option')].map((o) => o.value)).toEqual(['1/0', '2/0', '7/0'])
  })
})
