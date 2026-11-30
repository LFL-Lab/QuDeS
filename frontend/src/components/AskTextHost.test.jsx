import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AskTextHost from './AskTextHost.jsx'
import { askText, identifierError } from '../ui/askText.js'

describe('AskTextHost', () => {
  it('asks in the app: checks the name while typed, Enter accepts, Esc cancels', () => {
    render(<AskTextHost />)
    const got = vi.fn()
    act(() => askText({ title: 'New parameter', label: 'Name', initial: 'pad_w', validate: (v) => identifierError(v, ['taken']) }, got))
    const box = screen.getByRole('textbox')
    expect(box).toHaveValue('pad_w')
    fireEvent.change(box, { target: { value: '9x' } })
    expect(screen.getByText(/not starting with a digit/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled()
    fireEvent.change(box, { target: { value: 'taken' } })
    expect(screen.getByText('taken is taken already')).toBeInTheDocument()
    fireEvent.change(box, { target: { value: ' gap_w ' } })
    fireEvent.submit(box.closest('form'))
    expect(got).toHaveBeenCalledWith('gap_w')
    expect(screen.queryByRole('dialog')).toBeNull()

    act(() => askText({ title: 'Again' }, got))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(got).toHaveBeenLastCalledWith(null)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('without a host the browser prompt answers at once', () => {
    const spy = vi.spyOn(window, 'prompt').mockReturnValue('  w  ')
    const got = vi.fn()
    askText({ label: 'Name', initial: 'a' }, got)
    expect(spy).toHaveBeenCalledWith('Name', 'a')
    expect(got).toHaveBeenCalledWith('w')
    spy.mockRestore()
  })
})
