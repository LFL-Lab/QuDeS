import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import StatesPanel from './StatesPanel.jsx'

const STATE = {
  id: '20260928-120000_q3d', name: 'Q3D run', saved_at: 1790620000, script_changed: true,
  summary: { simulation: 'q3d', simulator: 'ansys', mesh_rules: 5, merged: 4, junction_wires: 1, open_ends: 1, region: true },
}

describe('StatesPanel', () => {
  it('saves under the typed name and clears the field', async () => {
    const onSave = vi.fn().mockResolvedValue(true)
    render(<StatesPanel states={[]} onSave={onSave} onLoad={() => {}} onDelete={() => {}} />)
    const save = screen.getByRole('button', { name: /Save/ })
    expect(save).toBeEnabled() // never grayed out: without a name it says to type one
    const input = screen.getByLabelText('State name')
    fireEvent.change(input, { target: { value: '  Q3D run  ' } })
    fireEvent.click(save)
    expect(onSave).toHaveBeenCalledWith('Q3D run')
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('lists states with what they hold, a changed-script flag, load and delete', () => {
    const onLoad = vi.fn()
    const onDelete = vi.fn()
    render(<StatesPanel states={[STATE]} onSave={() => {}} onLoad={onLoad} onDelete={onDelete} />)
    expect(screen.getByText(/q3d · 5 mesh rules · 4 merged · 1 JJ wire · 1 open end · region/)).toBeInTheDocument()
    expect(screen.getByText(/script changed/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load Q3D run' }))
    expect(onLoad).toHaveBeenCalledWith(STATE)
    fireEvent.click(screen.getByRole('button', { name: 'Delete Q3D run' }))
    expect(onDelete).toHaveBeenCalledWith(STATE)
  })
})
