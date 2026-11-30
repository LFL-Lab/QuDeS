import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LayerLibrary from './LayerLibrary.jsx'

const LIB = {
  title: 'Example foundry layers', summary: 'Waiver note.', notes: { 1: 'Note one' },
  purposes: [
    { name: 'Drawing', datatype: 0, signifies: 'Drawn shapes', used_with: 'all', manufactured: true },
    { name: 'Fill', datatype: 4, signifies: 'Fill', used_with: 'base_metal', manufactured: true },
    { name: 'Marker', datatype: 9, signifies: 'Markers', used_with: 'manufactured' },
  ],
  tiers: [{ name: 'Top Tier', layers: [
    { name: 'M1', description: 'First base metal', gds: 7, datatype: 0, color: '#ff0', notes: [], waiver: false, group: 'base_metal' },
    { name: 'SPACER', description: 'Spacer posts', gds: 41, datatype: 0, color: '#08f', notes: [1], waiver: true, group: 'fabricated' },
    { name: 'Edge', description: 'Chip extent', gds: 900, datatype: 0, color: '#888', notes: [], waiver: false, group: 'auxiliary' },
  ] }],
}
const FOUNDRY = { id: 'acme', label: 'Example foundry', library: LIB }
const OTHER = { id: 'other', label: 'Other fab', library: { tiers: [{ name: 'T', layers: [] }] } }

describe('LayerLibrary', () => {
  it('shows nothing without a table', () => {
    const { container } = render(<LayerLibrary foundries={[]} layers={[]} onAdd={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('is collapsed, lists the tiers and purposes and adds a layer the layout lacks', () => {
    const onAdd = vi.fn()
    render(<LayerLibrary foundries={[FOUNDRY]} foundry="acme" layers={[{ key: '7/0' }]} onAdd={onAdd} />)
    expect(screen.getByTestId('layer-library')).not.toHaveAttribute('open')
    expect(screen.getByText('Top Tier')).toBeInTheDocument()
    expect(screen.getByText('in layout')).toBeInTheDocument() // M1 (7/0) is already there
    expect(screen.getByTestId('library-purposes')).toHaveTextContent('Used with')
    fireEvent.click(screen.getByRole('button', { name: 'Add layer SPACER' }))
    expect(onAdd).toHaveBeenCalledWith(LIB.tiers[0].layers[1], LIB.purposes[0])
    expect(screen.getByText('waiver')).toBeInTheDocument()
  })

  it('offers only the purposes a layer may use and adds it with the chosen one', () => {
    const onAdd = vi.fn()
    render(<LayerLibrary foundries={[FOUNDRY]} foundry="acme" layers={[]} onAdd={onAdd} />)
    const opts = (name) => [...screen.getByLabelText(`Purpose of ${name}`).querySelectorAll('option')].map((o) => o.textContent)
    expect(opts('M1')).toEqual(['Drawing (0)', 'Fill (4)', 'Marker (9)']) // a base metal is also a manufactured layer
    expect(opts('SPACER')).toEqual(['Drawing (0)', 'Marker (9)']) // fill is for base metals only
    expect(screen.queryByLabelText('Purpose of Edge')).toBeNull() // auxiliary: only the all-layers purposes, so just drawing
    fireEvent.change(screen.getByLabelText('Purpose of M1'), { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add layer M1' }))
    expect(onAdd).toHaveBeenCalledWith(LIB.tiers[0].layers[0], LIB.purposes[1])
  })

  it('switches foundry', () => {
    const onFoundry = vi.fn()
    render(<LayerLibrary foundries={[FOUNDRY, OTHER]} foundry="acme" onFoundry={onFoundry} layers={[]} onAdd={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Foundry layer convention'), { target: { value: 'other' } })
    expect(onFoundry).toHaveBeenCalledWith('other')
  })
})
