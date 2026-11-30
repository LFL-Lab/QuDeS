import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CodeView from './CodeView.jsx'

// CodeView (builder/CodeView.jsx) shows source code in the Component builder's Code tab, colored by builder/highlight.js.
//
// - Without `onChange` it is read-only: a <pre> labeled `ariaLabel`, with `data-language`, holding the text split into
//   tokens (each colored token a <span class="tok-<kind>">) plus a trailing newline so a last empty line takes room.
// - With `onChange` it is editable: a <textarea> (labeled `ariaLabel`, no spell check, no wrapping) lies over the same
//   highlighted <pre> (hidden from assistive technology). The textarea's own letters are transparent, so the colors show
//   through while caret, selection and undo stay the browser's. Every edit calls onChange(newText).
// - Scrolling the textarea scrolls the colored copy behind it to the same place, so the two stay aligned.
// - Tab inserts four spaces at the caret (replacing a selection) instead of moving focus, and puts the caret after them on
//   the next frame; Tab with Shift / Ctrl / Alt / Meta is left to the browser (moving focus as usual).

describe('CodeView', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('read-only: a labeled <pre> with the language and the tokens colored by kind', () => {
    render(<CodeView text={'def make(self):\n    return 1\n'} language="python" ariaLabel="Qiskit Metal class" />)
    const pre = screen.getByLabelText('Qiskit Metal class')
    expect(pre.tagName).toBe('PRE')
    expect(pre).toHaveAttribute('data-language', 'python')
    expect(pre.textContent).toBe('def make(self):\n    return 1\n\n') // the text plus the room for a last empty line
    expect(pre.querySelector('.tok-keyword').textContent).toBe('def')
    expect(pre.querySelector('.tok-function').textContent).toBe('make')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('the language defaults to Python; JSON is colored as JSON', () => {
    const { rerender } = render(<CodeView text="x = 1" ariaLabel="code" />)
    expect(screen.getByLabelText('code')).toHaveAttribute('data-language', 'python')
    rerender(<CodeView text={'{"a": 1}'} language="json" ariaLabel="code" />)
    expect(screen.getByLabelText('code')).toHaveAttribute('data-language', 'json')
    expect(screen.getByLabelText('code').querySelectorAll('span[class^="tok-"]').length).toBeGreaterThan(0)
  })

  it('editable: a textarea over the colored copy; typing reports the new text', () => {
    const onChange = vi.fn()
    const { container } = render(<CodeView text="x = 1" onChange={onChange} ariaLabel="Edit code" />)
    const area = screen.getByRole('textbox', { name: 'Edit code' })
    expect(area.tagName).toBe('TEXTAREA')
    expect(area).toHaveValue('x = 1')
    expect(area).toHaveAttribute('spellcheck', 'false')
    expect(area).toHaveAttribute('wrap', 'off')
    const back = container.querySelector('pre')
    expect(back).toHaveAttribute('aria-hidden', 'true')
    expect(back.textContent).toBe('x = 1\n')
    fireEvent.change(area, { target: { value: 'x = 2' } })
    expect(onChange).toHaveBeenCalledWith('x = 2')
  })

  it('scrolling the textarea scrolls the colored copy with it', () => {
    const { container } = render(<CodeView text={'a\n'.repeat(200)} onChange={() => {}} ariaLabel="Edit code" />)
    const area = screen.getByRole('textbox')
    const back = container.querySelector('pre')
    area.scrollTop = 120
    area.scrollLeft = 30
    fireEvent.scroll(area)
    expect(back.scrollTop).toBe(120)
    expect(back.scrollLeft).toBe(30)
  })

  it('Tab puts four spaces at the caret, replacing a selection, and leaves the caret after them', () => {
    const frames = []
    vi.stubGlobal('requestAnimationFrame', (cb) => frames.push(cb))
    const onChange = vi.fn()
    render(<CodeView text="abcdef" onChange={onChange} ariaLabel="Edit code" />)
    const area = screen.getByRole('textbox')
    area.setSelectionRange(2, 4) // "cd" selected
    const ev = fireEvent.keyDown(area, { key: 'Tab' })
    expect(ev).toBe(false) // the default (leaving the field) is prevented
    expect(onChange).toHaveBeenCalledWith('ab    ef')
    frames.forEach((f) => f())
    expect(area.selectionStart).toBe(6)
    expect(area.selectionEnd).toBe(6)
  })

  it('Tab with a modifier, and other keys, are left to the browser', () => {
    const onChange = vi.fn()
    render(<CodeView text="abc" onChange={onChange} ariaLabel="Edit code" />)
    const area = screen.getByRole('textbox')
    for (const mod of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) expect(fireEvent.keyDown(area, { key: 'Tab', [mod]: true })).toBe(true)
    expect(fireEvent.keyDown(area, { key: 'Enter' })).toBe(true)
    expect(onChange).not.toHaveBeenCalled()
  })
})
