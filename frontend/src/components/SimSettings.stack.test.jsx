// The Model & GDS tab for a chip stack loaded as one design: a Chip stack section (a row per chip, its substrate picked
// per chip, the gap and the bumps), a Chip column in the layer table, no single substrate thickness. A single chip's tab
// shows none of it.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it } from 'vitest'
import designState from '../state/designState.js'
import { STACK_DESIGN } from '../test-utils/stackDesign.js'
import SimSettings from './SimSettings.jsx'

const SINGLE = { units: 'mm', chips: [{ name: 'main', bounds: [-1, -1, 1, 1] }], layers: [1], components: [], shapes: [] }

const renderIt = (design, path) => render(<SimSettings design={design} scriptPath={path} />, { wrapper: MemoryRouter })

describe('Model & GDS tab of a chip stack', () => {
  beforeEach(() => {
    localStorage.clear()
    designState.simTab = 'model'
    designState.simCollapsed = false
  })

  it('lists the chips with their substrate and asks about the gap and the bumps', () => {
    renderIt(STACK_DESIGN, 'D:\\d\\flip.py')
    expect(screen.getByRole('group', { name: 'Chip stack' })).toBeInTheDocument()
    expect(screen.getByText('down (flip chip)')).toBeInTheDocument()
    expect(screen.getByText('Level 2 · readout')).toBeInTheDocument()
    expect(screen.getByLabelText('Between the chips')).toHaveValue('vacuum')
    expect(screen.getByLabelText('Include bumps')).toHaveValue('conductor')
    expect(screen.queryByLabelText('Fill permittivity εr')).toBeNull()
    fireEvent.change(screen.getByLabelText('Between the chips'), { target: { value: 'dielectric' } })
    expect(screen.getByLabelText('Fill permittivity εr')).toHaveValue(3)
    const substrate = screen.getByRole('group', { name: 'Substrate' })
    expect(within(substrate).queryByLabelText('Thickness')).toBeNull() // each chip has its own
  })

  it('says each layer\'s chip in the layer table', () => {
    renderIt(STACK_DESIGN, 'D:\\d\\flip.py')
    const table = screen.getByText('Level 2 · readout · face down').closest('table')
    expect(within(table).getByRole('columnheader', { name: 'Chip' })).toBeInTheDocument()
    expect(within(table).getByText('Level 1 · face up')).toBeInTheDocument()
  })

  it('shows a single chip as one chip: no stack section, no Chip column, one substrate thickness (the Design tab’s, else empty for the user)', () => {
    renderIt(SINGLE, 'D:\\d\\chip.py')
    expect(screen.queryByRole('group', { name: 'Chip stack' })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Chip' })).toBeNull()
    const thickness = within(screen.getByRole('group', { name: 'Substrate' })).getByLabelText('Thickness')
    expect(thickness).toHaveValue(null) // no thickness of the app's own
    expect(thickness).toHaveAttribute('aria-invalid', 'true')
  })
})
