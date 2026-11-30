import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionModes from './JunctionModes.jsx'

// JunctionModes: the "Junction modes" box of the Schematic tab's scikit-rf engine (components/JunctionModes.jsx;
// the numbers come from the backend, services/schematic/skrf/modes.py).
//
// The chosen junction is taken out of the circuit and the admittance of the rest is read across it; the modes are the
// frequencies where the total susceptance vanishes, with the junction put back as Lj ∥ Cj. The box is controlled by
// the page: `junctions` to choose from, `target` (the chosen one), `range` ({ start, stop } in GHz; blank shows the
// page's sweep as a placeholder), `state` of the last search ({ status, res | error }), `stale` once the sheet changed,
// and onTarget / onRange / onRun. A result lists per mode f, Q (∞ for a lossless mode), C_eff, E_C/h, anharmonicity
// and the junction's share; with several modes the cross-Kerr matrix χ follows. No mode in the range says so with Lj.

const RES = {
  component: 'J1',
  lj_nh: 10.9,
  cj_ff: 2,
  ej_ghz: 15,
  range_ghz: [1, 10],
  modes: [
    { f_ghz: 5.123456, q: null, c_eff_ff: 80.5, ec_mhz: 240.6, anharmonicity_mhz: -230.1, participation: 0.912 },
    { f_ghz: 7.5, q: 12345.6, c_eff_ff: 60, ec_mhz: 300, anharmonicity_mhz: -2.5, participation: 0.05 },
  ],
  cross_kerr_mhz: [
    [-460.2, -21.5],
    [-21.5, -5],
  ],
}

function mount(props = {}) {
  const handlers = { onTarget: vi.fn(), onRange: vi.fn(), onRun: vi.fn() }
  render(
    <JunctionModes
      junctions={[{ id: 'J1' }, { id: 'J2' }]}
      target="J1"
      range={{ start: '', stop: '' }}
      sweep={{ start: '1', stop: '10' }}
      state={null}
      stale={false}
      {...handlers}
      {...props}
    />,
  )
  return handlers
}
const tables = () => within(screen.getByTestId('junction-modes')).queryAllByRole('table')

describe('JunctionModes setup', () => {
  it('chooses among the junctions and changes the search range, the sweep shown as the default', () => {
    const h = mount({ range: { start: '4', stop: '' } })
    const pick = screen.getByLabelText('Junction')
    expect(within(pick).getAllByRole('option').map((o) => o.textContent)).toEqual(['J1', 'J2'])
    fireEvent.change(pick, { target: { value: 'J2' } })
    expect(h.onTarget).toHaveBeenCalledWith('J2')
    expect(screen.getByLabelText('Mode search start')).toHaveValue('4')
    expect(screen.getByLabelText('Mode search stop')).toHaveAttribute('placeholder', '10')
    fireEvent.change(screen.getByLabelText('Mode search stop'), { target: { value: '8' } })
    expect(h.onRange).toHaveBeenCalledWith({ start: '4', stop: '8' })
    fireEvent.change(screen.getByLabelText('Mode search start'), { target: { value: '2' } })
    expect(h.onRange).toHaveBeenLastCalledWith({ start: '2', stop: '' })
  })

  it('Find modes runs the search; it waits while one runs and needs a junction', () => {
    const h = mount()
    fireEvent.click(screen.getByRole('button', { name: /Find modes/ }))
    expect(h.onRun).toHaveBeenCalled()
    mount({ state: { status: 'running' } })
    expect(screen.getAllByRole('button', { name: /Find modes/ })[1]).toBeDisabled()
    mount({ target: '' })
    expect(screen.getAllByRole('button', { name: /Find modes/ })[2]).toBeDisabled()
  })

  it('shows a failed search', () => {
    mount({ state: { status: 'error', error: 'J1 is not connected to anything' } })
    expect(screen.getByRole('alert')).toHaveTextContent('J1 is not connected to anything')
  })
})

describe('JunctionModes result', () => {
  it('lists each mode with its numbers; a lossless mode has Q = ∞', () => {
    mount({ state: { status: 'ok', res: RES } })
    expect(screen.getByTestId('junction-modes')).toHaveTextContent('J1: Lj = 10.9 nH · Cj = 2 fF · EJ/h = 15 GHz')
    const rows = within(tables()[0]).getAllByRole('row').slice(1)
    expect(rows.map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ['1', '5.12346', '∞', '80.5', '240.6', '-230.1', '0.912'],
      ['2', '7.5', '12300', '60', '300', '-2.5', '0.05'],
    ])
  })

  it('with several modes adds the cross-Kerr matrix', () => {
    mount({ state: { status: 'ok', res: RES } })
    expect(screen.getByRole('heading', { name: 'Cross-Kerr χ (MHz)' })).toBeInTheDocument()
    const kerr = tables()[1]
    expect([...kerr.querySelectorAll('thead th')].map((c) => c.textContent)).toEqual(['', 'mode 1', 'mode 2'])
    expect(within(kerr).getAllByRole('row')[1].textContent).toBe('mode 1-460.2-21.5')
  })

  it('a single mode has no cross-Kerr matrix', () => {
    mount({ state: { status: 'ok', res: { ...RES, modes: RES.modes.slice(0, 1), cross_kerr_mhz: [[-460.2]] } } })
    expect(tables()).toHaveLength(1)
    expect(screen.queryByText(/Cross-Kerr/)).toBeNull()
  })

  it('no mode in the range says so', () => {
    mount({ state: { status: 'ok', res: { ...RES, modes: [], range_ghz: [1, 3] } } })
    expect(screen.getByText('No mode between 1 and 3 GHz. Lj = 10.9 nH.')).toBeInTheDocument()
    expect(tables()).toHaveLength(0)
  })

  it('an out-of-date result is marked', () => {
    mount({ state: { status: 'ok', res: RES }, stale: true })
    expect(screen.getByTestId('junction-modes')).toHaveClass('stale')
    expect(screen.getByText('The schematic changed since these modes were found. Find them again.')).toBeInTheDocument()
  })
})
