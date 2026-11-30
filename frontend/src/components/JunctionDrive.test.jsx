import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionDrive, { hbRequest } from './JunctionDrive.jsx'

// JunctionDrive: the "Junction harmonic balance" box of the Schematic tab's scikit-rf engine (components/JunctionDrive.jsx;
// the numbers come from services/schematic/skrf/hb.py). The form becomes the request body (hbRequest); the page runs it
// and passes the state. A drive result draws |S| at the tone per sweep point (the downward sweep dashed) and a junction
// quantity; a pumped result draws the signal's S, the idlers and the junction's pumped state.

const CFG = {
  analysis: 'drive', port: '', signalPort: '', fStart: '4', fStop: '6', fPoints: '101', pump: '', power: '-130', dc: '0',
  sweepVar: 'power', sStart: '-140', sStop: '-120', sPoints: '3', harmonics: '8', sidebands: '3', direction: 'both',
}

const BASE = { ok: true, component: 'J1', ic_na: 200, lj_nh: 1.646, cj_ff: 5, l_dc_nh: null, harmonics: 8, warnings: [], freq_ghz: [4, 5, 6],
  ports: [{ id: 'P1', z0: 50 }] }
const row = (v) => [[v, v, v]]
const DRIVE = {
  ...BASE, analysis: 'drive', port: 'P1', sweep: { var: 'power', values: [-140, -130] }, harmonic_orders: [2, 3],
  runs: Object.fromEntries(['up', 'down'].map((d) => [d, {
    s_re: [row(1), row(0.9)], s_im: [row(0), row(0.1)], converged: [[true, true, true], [true, true, true]],
    harmonics_db: [[row(-80), row(-60)], [row(-50), row(-20)]],
    junction: Object.fromEntries(['phi_amp', 'i_peak', 'i1', 'lj_tone_nh', 'lj_small_nh', 'phi_dc'].map((k) => [k, [[0.1, 0.2, 0.1], [0.2, 0.4, 0.2]]])),
  }])),
}
const PUMPED = {
  ...BASE, analysis: 'pumped', pump_port: 'P1', signal_port: 'P1', pump_ghz: 5.0, sidebands: 1, sweep: { var: 'none', values: [-130] },
  s_re: [row(1.5)], s_im: [row(0)], converged: [true],
  idlers: [{ m: -1, f_ghz: [1, 0, 1], db: [row(-3)] }, { m: 1, f_ghz: [9, 10, 11], db: [row(-40)] }],
  junction: { phi_dc: [0], phi_amp: [0.25], phi_swing: [0.25], i_peak: [0.247], i1: [0.24], lj_tone_nh: [1.7], lj_small_nh: [1.69] },
}

function mount(props = {}) {
  const onRun = vi.fn()
  render(<JunctionDrive junctions={[{ id: 'J1' }]} target="J1" onTarget={vi.fn()} ports={['P1', 'P2']} sweep={{ start: '4', stop: '6' }}
    state={null} stale={false} onRun={onRun} {...props} />)
  return onRun
}

describe('hbRequest', () => {
  it('makes a drive request with a power sweep and both directions', () => {
    expect(hbRequest(CFG, 'J1').body).toEqual({
      component: 'J1', analysis: 'drive', port: null, freq: { start: 4, stop: 6, points: 101 }, power_dbm: -130, dc_ua: 0, harmonics: 8,
      sweep: { var: 'power', start: -140, stop: -120, points: 3 }, direction: 'both',
    })
  })
  it('makes a pumped request; an empty pump power is the pump off', () => {
    const { body } = hbRequest({ ...CFG, analysis: 'pumped', pump: '5.1', power: '', sweepVar: 'dc', sStart: '0', sStop: '0.1', signalPort: 'P2' }, 'J1')
    expect(body).toMatchObject({ analysis: 'pumped', pump_ghz: 5.1, power_dbm: null, signal_port: 'P2', sidebands: 3, sweep: { var: 'dc' } })
    expect(body.direction).toBeUndefined()
  })
  it('names what is missing', () => {
    expect(hbRequest({ ...CFG, fStop: '' }, 'J1').error).toMatch(/frequency sweep/)
    expect(hbRequest({ ...CFG, sweepVar: 'none', power: '' }, 'J1').error).toMatch(/power of the drive/)
    expect(hbRequest({ ...CFG, analysis: 'pumped' }, 'J1').error).toMatch(/pump frequency/)
  })
  it('does not take text that is no number for a value', () => {
    expect(hbRequest({ ...CFG, power: 'abc' }, 'J1').error).toBe('The power must be a number.')
    expect(hbRequest({ ...CFG, dc: 'x' }, 'J1').error).toBe('The DC bias must be a number.')
    expect(hbRequest({ ...CFG, harmonics: '1,5' }, 'J1').error).toBe('The harmonics must be a number.')
    expect(hbRequest({ ...CFG, analysis: 'pumped', pump: 'abc' }, 'J1').error).toBe('The pump frequency must be a number.')
    expect(hbRequest({ ...CFG, analysis: 'pumped', pump: '5', sidebands: 'two' }, 'J1').error).toBe('The sidebands must be a number.')
  })
})

describe('JunctionDrive', () => {
  it('runs the form and shows a problem instead of running', () => {
    const onRun = mount()
    fireEvent.click(screen.getByRole('button', { name: /Run harmonic balance/ }))
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ analysis: 'drive', direction: 'both' }))
    fireEvent.change(screen.getByLabelText('Analysis'), { target: { value: 'pumped' } })
    expect(screen.getByLabelText('Pump frequency')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Run harmonic balance/ }))
    expect(screen.getByRole('alert')).toHaveTextContent('pump frequency')
    expect(onRun).toHaveBeenCalledTimes(1)
  })

  it('draws a drive result: S at the tone per power, up and down, and the junction', () => {
    mount({ state: { status: 'ok', res: DRIVE } })
    const box = screen.getByTestId('junction-drive-result')
    expect(box).toHaveTextContent('no DC path across it')
    expect(box).toHaveTextContent('Dashed: the downward sweep')
    expect(within(screen.getByLabelText('Junction quantity')).getAllByRole('option')).toHaveLength(6)
    expect(within(screen.getByLabelText('Harmonic order')).getAllByRole('option').map((o) => o.textContent)).toEqual(['2f', '3f'])
    expect(screen.getByLabelText('Harmonic order')).toHaveValue('3')
  })

  it('draws a pumped result with its idlers and the junction state', () => {
    mount({ state: { status: 'ok', res: PUMPED } })
    expect(within(screen.getByLabelText('Idler')).getAllByRole('option').map((o) => o.textContent)).toEqual(['|fs − 1 fp|', '|fs + 1 fp|'])
    const table = screen.getByTestId('junction-drive-state')
    expect(table).toHaveTextContent('0.25')
    expect(table).toHaveTextContent('1.69')
  })

  it('draws a pumped result with the pump off and no idlers, without the idler section', () => {
    mount({ state: { status: 'ok', res: { ...PUMPED, sidebands: 0, idlers: [] } } })
    expect(screen.queryByLabelText('Idler')).toBeNull()
    expect(screen.queryByText('Idlers')).toBeNull()
    expect(screen.getByTestId('junction-drive-state')).toHaveTextContent('1.69')
  })

  it('says when the schematic changed since the run', () => {
    mount({ state: { status: 'ok', res: DRIVE }, stale: true })
    expect(screen.getByText(/changed since this run/)).toBeInTheDocument()
  })

  it('shows the error of a failed run', () => {
    mount({ state: { status: 'error', error: 'no convergence' } })
    expect(screen.getByRole('alert')).toHaveTextContent('no convergence')
  })
})
