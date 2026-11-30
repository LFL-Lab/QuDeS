import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DraftField, MultiPick } from './fields.jsx'

// The two input widgets of the Component builder's side panels (builder/fields.jsx).
//
// DraftField - a text field for a formula or number:
// - typing calls onDraft(text) on every key (a live preview, not an undo step);
// - leaving the field or pressing Enter calls onCommit(text) once - only when the text differs from what it was when
//   editing began - so one edit is one undo step;
// - Escape puts the original text back and calls onDraft(original, true) so the preview is undone;
// - while not being edited it follows `value` (a drag, an undo or another selection changes what it shows); while it is
//   being edited it keeps what the user typed;
// - `type="number"` gets step="any"; `width` sets its inline width; `disabled`, `title` and `ariaLabel` pass through.
//
// MultiPick - a dropdown of checkboxes to pick several options ({ key, label, short? }) at once:
// - the button shows the placeholder when nothing is chosen, the short labels (or labels) of one or two choices, and
//   "<n> sizes" for more;
// - clicking it opens the list; ticking / unticking calls onChange with the new list of keys;
// - a click outside or Escape closes it; a click inside keeps it open;
// - an `action` ({ label, run }) adds a button under the list, disabled while nothing is chosen, that runs with the chosen
//   keys and closes the list.

describe('DraftField', () => {
  const setup = (props = {}) => {
    const onDraft = vi.fn()
    const onCommit = vi.fn()
    const utils = render(<DraftField ariaLabel="Value" value="10" onDraft={onDraft} onCommit={onCommit} {...props} />)
    return { ...utils, onDraft, onCommit, field: screen.getByLabelText('Value') }
  }

  it('typing previews every change; leaving the field commits it once', () => {
    const { field, onDraft, onCommit } = setup()
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: '1' } })
    fireEvent.change(field, { target: { value: '12' } })
    expect(onDraft.mock.calls).toEqual([['1'], ['12']])
    expect(onCommit).not.toHaveBeenCalled()
    fireEvent.blur(field)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith('12')
  })

  it('Enter commits too', () => {
    const { field, onCommit } = setup()
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: 'w/2' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onCommit).toHaveBeenCalledWith('w/2')
  })

  it('leaving without a change commits nothing', () => {
    const { field, onCommit } = setup()
    fireEvent.focus(field)
    fireEvent.blur(field)
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: '11' } })
    fireEvent.change(field, { target: { value: '10' } }) // typed back to what it was
    fireEvent.blur(field)
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('a blur after the edit already finished does not commit a second time', () => {
    const { field, onCommit } = setup()
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: '5' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    fireEvent.blur(field)
    expect(onCommit).toHaveBeenCalledTimes(1)
  })

  it('Escape puts the old text back and undoes the preview', () => {
    const { field, onDraft, onCommit } = setup()
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: '99' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(field).toHaveValue('10')
    expect(onDraft).toHaveBeenLastCalledWith('10', true)
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('follows its value while not edited, and keeps the typed text while it is', () => {
    const { field, rerender, onDraft, onCommit } = setup()
    rerender(<DraftField ariaLabel="Value" value={20} onDraft={onDraft} onCommit={onCommit} />)
    expect(field).toHaveValue('20')
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: '25' } })
    rerender(<DraftField ariaLabel="Value" value={30} onDraft={onDraft} onCommit={onCommit} />)
    expect(field).toHaveValue('25')
  })

  it('an empty value shows an empty field', () => {
    render(<DraftField ariaLabel="Empty" value={null} />)
    expect(screen.getByLabelText('Empty')).toHaveValue('')
  })

  it('works without callbacks; a new edit starts from the value it is given (an uncommitted text is not kept)', () => {
    render(<DraftField ariaLabel="Bare" value="1" />)
    const f = screen.getByLabelText('Bare')
    fireEvent.focus(f)
    fireEvent.change(f, { target: { value: '2' } })
    fireEvent.blur(f)
    fireEvent.focus(f)
    fireEvent.keyDown(f, { key: 'Escape' })
    expect(f).toHaveValue('1')
  })

  it('number type, width, title and disabled pass through; text fields have no step and no spell check', () => {
    render(
      <>
        <DraftField ariaLabel="N" value="1" type="number" width="5rem" title="Micrometers" disabled />
        <DraftField ariaLabel="T" value="a" />
      </>,
    )
    const n = screen.getByLabelText('N')
    expect(n).toHaveAttribute('type', 'number')
    expect(n).toHaveAttribute('step', 'any')
    expect(n.style.width).toBe('5rem')
    expect(n).toHaveAttribute('title', 'Micrometers')
    expect(n).toBeDisabled()
    const t = screen.getByLabelText('T')
    expect(t).not.toHaveAttribute('step')
    expect(t).toHaveAttribute('spellcheck', 'false')
    expect(t).toHaveClass('sim-input')
  })
})

describe('MultiPick', () => {
  const OPTIONS = [
    { key: 'w', label: 'shape1 width (80)', short: 'shape1 width' },
    { key: 'h', label: 'shape1 height (40)', short: 'shape1 height' },
    { key: 'f', label: 'p1 fillet (0)' },
  ]
  const setup = (chosen = [], extra = {}) => {
    const onChange = vi.fn()
    const utils = render(<MultiPick ariaLabel="Drives" placeholder="nothing yet" options={OPTIONS} chosen={chosen} onChange={onChange} {...extra} />)
    return { ...utils, onChange, button: screen.getByRole('button', { name: 'Drives' }) }
  }

  it('the button summarizes the choice: placeholder, one or two short labels, or a count', () => {
    const { button, rerender, onChange } = setup()
    expect(button).toHaveTextContent('nothing yet')
    expect(button).toHaveAttribute('aria-haspopup', 'listbox')
    rerender(<MultiPick ariaLabel="Drives" placeholder="nothing yet" options={OPTIONS} chosen={['h']} onChange={onChange} />)
    expect(button).toHaveTextContent('shape1 height')
    rerender(<MultiPick ariaLabel="Drives" placeholder="nothing yet" options={OPTIONS} chosen={['w', 'f']} onChange={onChange} />)
    expect(button).toHaveTextContent('shape1 width, p1 fillet (0)') // no short label: the label
    rerender(<MultiPick ariaLabel="Drives" placeholder="nothing yet" options={OPTIONS} chosen={['w', 'h', 'f']} onChange={onChange} />)
    expect(button).toHaveTextContent('3 sizes')
  })

  it('opens a list of checkboxes; ticking adds, unticking removes', () => {
    const { button, onChange } = setup(['w'])
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    const list = screen.getByRole('listbox', { name: 'Drives' })
    expect(list).toHaveAttribute('aria-multiselectable', 'true')
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes.map((b) => b.checked)).toEqual([true, false, false])
    fireEvent.click(boxes[1])
    expect(onChange).toHaveBeenLastCalledWith(['w', 'h'])
    fireEvent.click(boxes[0])
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  it('a click outside or Escape closes the list; a click inside keeps it; the button toggles it', () => {
    const { button } = setup()
    fireEvent.click(button)
    fireEvent.mouseDown(screen.getByRole('listbox'))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.click(button)
    fireEvent.keyDown(window, { key: 'a' })
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.click(button)
    fireEvent.click(button)
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('an action runs with the chosen keys and closes the list; it is disabled while nothing is chosen', () => {
    const run = vi.fn()
    const { button, rerender, onChange } = setup([], { action: { label: 'Drive with w', run } })
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: 'Drive with w' })).toBeDisabled()
    rerender(<MultiPick ariaLabel="Drives" placeholder="nothing yet" options={OPTIONS} chosen={['h', 'f']} onChange={onChange} action={{ label: 'Drive with w', run }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Drive with w' }))
    expect(run).toHaveBeenCalledWith(['h', 'f'])
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('without an action there is no button under the list', () => {
    const { button } = setup()
    fireEvent.click(button)
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })
})
