// OpenEndsPanel lists the open ends (ground-plane cutouts next to picked
// metal edges) and edits their length / side margin. Number cells keep their
// own text while typing and only commit a valid, changed value on blur/Enter;
// anything else snaps back to the current value.
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import OpenEndsPanel from './OpenEndsPanel.jsx'

const END = { id: 'o1', name: 'open1', length_um: 6, margin_um: 4 }
const renderPanel = (props = {}) =>
  render(<OpenEndsPanel ends={[END]} onChange={vi.fn()} onHighlight={vi.fn()} {...props} />)

describe('OpenEndsPanel', () => {
  it('without open ends, hints how to add one (depending on whether the tool is active); no table, no own heading', () => {
    const { rerender } = render(<OpenEndsPanel ends={[]} onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.queryByRole('heading')).toBeNull() // the tab's section title shows "Open ends (n)"
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText(/Use the Open to ground tool \(O\)/)).toBeInTheDocument()
    rerender(<OpenEndsPanel ends={[]} active onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.getByText(/Click a metal edge in the viewer/)).toBeInTheDocument()
  })

  it('the hint is shown with open ends too, and mentions the Gap tool for fine-meshing', () => {
    renderPanel()
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByText(/Use the Open to ground tool \(O\)/)).toBeInTheDocument()
    expect(screen.getByText(/Gap tool/)).toBeInTheDocument()
  })

  it('lists each end with its values', () => {
    renderPanel()
    expect(screen.getByText('open1')).toBeInTheDocument()
    expect(screen.getByLabelText('Open-end length')).toHaveValue(6)
    expect(screen.getByLabelText('Open-end side margin')).toHaveValue(4)
  })

  it('Enter commits like blur, and only the edited end changes', () => {
    const onChange = vi.fn()
    const other = { id: 'o2', name: 'open2', length_um: 1, margin_um: 1 }
    render(<OpenEndsPanel ends={[END, other]} onChange={onChange} onHighlight={() => {}} />)
    const len = screen.getAllByLabelText('Open-end length')[0]
    len.focus()
    fireEvent.change(len, { target: { value: '8' } })
    fireEvent.keyDown(len, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith([{ ...END, length_um: 8 }, other])
  })

  it('invalid or unchanged values snap back without a change', () => {
    const onChange = vi.fn()
    renderPanel({ onChange })
    const len = screen.getByLabelText('Open-end length')
    for (const bad of ['0', '-3', '', '6']) {
      // The length must be > 0 (and different); blank is not a number here.
      fireEvent.change(len, { target: { value: bad } })
      fireEvent.blur(len)
      expect(len).toHaveValue(6)
    }
    const margin = screen.getByLabelText('Open-end side margin')
    fireEvent.change(margin, { target: { value: '' } }) // blank is not 0
    fireEvent.blur(margin)
    expect(margin).toHaveValue(4)
    fireEvent.change(margin, { target: { value: '-1' } }) // a margin may be 0, never negative
    fireEvent.blur(margin)
    expect(margin).toHaveValue(4)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('follows new values from the parent', () => {
    const { rerender } = renderPanel()
    rerender(<OpenEndsPanel ends={[{ ...END, length_um: 12 }]} onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.getByLabelText('Open-end length')).toHaveValue(12)
  })

  it('hovering a row highlights that end in the viewer', () => {
    const onHighlight = vi.fn()
    const { rerender } = renderPanel({ onHighlight })
    const row = screen.getByText('open1').closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('o1')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
    rerender(<OpenEndsPanel ends={[END]} highlight="o1" onChange={() => {}} onHighlight={onHighlight} />)
    expect(screen.getByText('open1').closest('tr')).toHaveClass('highlight')
  })

  it('while busy: a spinner, and every input and button disabled', () => {
    const { container } = renderPanel({ busy: true })
    expect(container.querySelector('.spin')).not.toBeNull()
    expect(screen.getByLabelText('Open-end length')).toBeDisabled()
    expect(screen.getByLabelText('Open-end side margin')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete open1' })).toBeDisabled()
  })

  it('shows an error', () => {
    renderPanel({ error: 'Edge not on metal' })
    expect(screen.getByText('Edge not on metal')).toBeInTheDocument()
  })
})
