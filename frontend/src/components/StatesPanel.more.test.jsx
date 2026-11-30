// StatesPanel lists the saved states of a design (kept next to the script by
// the backend) and saves / loads / deletes them through callbacks - it holds
// no data itself except the name being typed. `busy` is null, 'save' or
// 'load:<id>' and disables every action while set.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import StatesPanel from './StatesPanel.jsx'

const noop = () => {}
const renderPanel = (props) => render(<StatesPanel states={[]} onSave={noop} onLoad={noop} onDelete={noop} {...props} />)
const state = (over = {}) => ({ id: 's1', name: 'Run A', saved_at: 0, summary: {}, ...over })

describe('StatesPanel: saving', () => {
  it('shows the count and an explanation when there are no states', () => {
    renderPanel()
    expect(screen.getByText('(0)')).toBeInTheDocument()
    expect(screen.getByText(/Close and Clear saved data don.t remove them/)).toBeInTheDocument()
  })

  it('Save is never grayed out for a missing name: clicking it without one says to type a name and saves nothing', () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const onSave = vi.fn()
    renderPanel({ onSave })
    const input = screen.getByLabelText('State name')
    const save = screen.getByRole('button', { name: /Save/ })
    expect(save).toBeEnabled()
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(save)
    expect(alert).toHaveBeenCalledWith(expect.stringMatching(/^Type a name for this state/))
    expect(input).toHaveFocus() // ready to type it
    fireEvent.submit(input.closest('form')) // Enter too
    expect(alert).toHaveBeenCalledTimes(2)
    expect(onSave).not.toHaveBeenCalled()
    alert.mockRestore()
  })

  it('keeps the typed name when the save fails', async () => {
    const onSave = vi.fn().mockResolvedValue(false)
    renderPanel({ onSave })
    const input = screen.getByLabelText('State name')
    fireEvent.change(input, { target: { value: 'keep me' } })
    fireEvent.submit(input.closest('form'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('keep me'))
    expect(input).toHaveValue('keep me')
  })

  it('while busy the name field and all buttons are disabled', () => {
    renderPanel({ busy: 'save', states: [state()] })
    expect(screen.getByLabelText('State name')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Load Run A' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete Run A' })).toBeDisabled()
  })

  it('shows an error', () => {
    renderPanel({ error: 'Disk full' })
    expect(screen.getByText('Disk full')).toBeInTheDocument()
  })
})

describe('StatesPanel: the list', () => {
  it('uses singular / plural and omits empty summary parts', () => {
    renderPanel({ states: [state({ summary: { mesh_rules: 1, junction_wires: 2, open_ends: 3, ports: 1 } })] })
    expect(screen.getByText('1 mesh rule · 2 JJ wires · 3 open ends · 1 port')).toBeInTheDocument()
  })

  it('names a non-Ansys simulator in front of the simulation', () => {
    renderPanel({
      states: [
        state({ id: 'a', name: 'A', summary: { simulation: 'eigenmode', simulator: 'palace', ports: 2 } }),
        state({ id: 'b', name: 'B', summary: { simulation: 'q3d' } }),
      ],
    })
    expect(screen.getByText('palace eigenmode · 2 ports')).toBeInTheDocument()
    expect(screen.getByText('q3d')).toBeInTheDocument()
  })

  it('a state without a summary or timestamp still renders; no changed-script flag unless set', () => {
    renderPanel({ states: [{ id: 'x', name: 'Bare' }] })
    expect(screen.getByText('Bare')).toBeInTheDocument()
    expect(screen.queryByText(/script changed/)).toBeNull()
  })

  it('the name tooltip is the note when there is one', () => {
    renderPanel({ states: [state({ note: 'before claw change' }), state({ id: 's2', name: 'Run B' })] })
    expect(screen.getByText('Run A')).toHaveAttribute('title', 'before claw change')
    expect(screen.getByText('Run B')).toHaveAttribute('title', 'Run B')
  })

  it('shows the saved time', () => {
    const t = 1790620000
    renderPanel({ states: [state({ saved_at: t })] })
    const expected = new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    expect(screen.getByText(expected)).toBeInTheDocument()
  })

  it('busy loading one state spins only its Load button', () => {
    const { container } = renderPanel({ busy: 'load:s2', states: [state(), state({ id: 's2', name: 'Run B' })] })
    const spinners = container.querySelectorAll('.spin')
    expect(spinners).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Load Run B' })).toContainElement(spinners[0])
  })
})
