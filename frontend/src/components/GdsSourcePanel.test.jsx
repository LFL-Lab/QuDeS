import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import GdsSourcePanel from './GdsSourcePanel.jsx'

// The layout open in GDS 4 Fab as a module's input: the states when nothing is open, the layer table with the Import GDS
// dialog's role names, and the signal strip width for the CPW module.

const TABLE = {
  roles: { metal: 'Metal', cut: 'Cut-out', ignore: 'Ignore' },
  layers: [{ key: '1/0', polygons: 2, area_um2: 5000, role: 'metal' }, { key: '1/1', polygons: 1, area_um2: 300, role: 'cut' }],
}
const ready = (extra = {}) => ({
  phase: 'ready', doc: { path: 'D:/chips/a.gds' }, cell: 'TOP', table: TABLE, stripUm: '', setRole: vi.fn(),
  setStripUm: vi.fn(), refresh: vi.fn(), ...extra,
})
const mount = (src, strip) => render(<MemoryRouter><GdsSourcePanel src={src} strip={strip} /></MemoryRouter>)

describe('GdsSourcePanel', () => {
  it('says so when nothing is open and offers to check again', () => {
    const refresh = vi.fn()
    mount({ phase: 'none', refresh })
    expect(screen.getByText(/No layout is open in GDS 4 Fab/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(refresh).toHaveBeenCalled()
  })

  it('shows the error when the layout is gone', () => {
    mount({ phase: 'error', error: 'That layout is not open. Open it again.', refresh: vi.fn() })
    expect(screen.getByRole('alert')).toHaveTextContent('not open')
  })

  it('names the file and cell, and sets the role of a layer with the dialog wording', () => {
    const src = ready()
    mount(src)
    expect(screen.getByText('a.gds')).toBeInTheDocument()
    expect(screen.getByText(/cell TOP/)).toBeInTheDocument()
    const select = screen.getByLabelText('Role of layer 1/1')
    expect([...select.options].map((o) => o.textContent)).toEqual(['Metal', 'Cut-out', 'Ignore'])
    expect(select).toHaveValue('cut')
    fireEvent.change(select, { target: { value: 'ignore' } })
    expect(src.setRole).toHaveBeenCalledWith('1/1', 'ignore')
    expect(screen.queryByLabelText('Signal strip width (µm)')).not.toBeInTheDocument()
  })

  it('offers the signal strip width only when asked', () => {
    const src = ready({ stripUm: '30' })
    mount(src, true)
    const input = screen.getByLabelText('Signal strip width (µm)')
    expect(input).toHaveValue('30')
    fireEvent.change(input, { target: { value: '25' } })
    expect(src.setStripUm).toHaveBeenCalledWith('25')
  })
})
