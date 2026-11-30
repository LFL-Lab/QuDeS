import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SParamsTab from './SParamsTab.jsx'
import { PALETTE } from '../../utils/results.js'

// SParamsTab is the S-parameters tab of the Results page. `data.sparams` holds the exported sweeps:
// [{name, freq_ghz: [...], traces: [{name: 'S(1,1)', re: [...], im: [...]}]}]. The user picks a sweep ("Sweep1 (3 pts)"),
// what to plot of the complex value (dB = 20 log10 |S|, magnitude, phase in degrees, real, imaginary), a log frequency
// axis, and which traces: by default the reflection traces S(i,i) (or the first four when there are none), with quick
// buttons Reflection / Transmission / All / None, a filter box and one checkbox per trace. Every trace keeps the same
// color (palette by its position) whatever is ticked. The plot is a LineChart, stubbed here to expose its inputs.

vi.mock('../LineChart.jsx', () => ({
  default: (p) => <pre data-testid="chart">{JSON.stringify({ series: p.series, xLabel: p.xLabel, yLabel: p.yLabel, logX: p.logX })}</pre>,
}))
const chart = () => JSON.parse(screen.getByTestId('chart').textContent)
const ids = () => chart().series.map((s) => s.id)

const TRACES = [
  { name: 'S(1,1)', re: [0.1, 0, -1], im: [0, 0.5, 0] },
  { name: 'S(2,1)', re: [1, 0.5, 0], im: [0, 0, 1] },
  { name: 'S(2,2)', re: [0.5, 0.5, 0.5], im: [0, 0, 0] },
  { name: 'S(1,2)', re: [null, 0, 0], im: [0, 0, 0] },
]
const DATA = {
  sparams: [
    { name: 'Sweep1', freq_ghz: [4, 5, 6], traces: TRACES },
    { name: 'Single', freq_ghz: [5], traces: [{ name: 'S(1,2)', re: [0.2], im: [0] }, { name: 'S(2,1)', re: [0.3], im: [0] }] },
  ],
}

describe('SParamsTab', () => {
  it('says when there are no S-parameters (only HFSS driven solutions with ports have them)', () => {
    render(<SParamsTab data={{}} />)
    expect(screen.getByText(/No S-parameters were exported for this setup/)).toBeInTheDocument()
    expect(screen.queryByTestId('chart')).toBeNull()
  })

  it('lists the sweeps with their point counts (singular for one)', () => {
    render(<SParamsTab data={DATA} />)
    expect([...screen.getByLabelText('Solution').querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Sweep1 (3 pts)', 'Single (1 pt)'])
  })

  it('plots the reflection traces in dB against frequency by default', () => {
    render(<SParamsTab data={DATA} />)
    const c = chart()
    expect(ids()).toEqual(['S(1,1)', 'S(2,2)'])
    expect(c.xLabel).toBe('Frequency (GHz)')
    expect(c.yLabel).toBe('Magnitude (dB)')
    expect(c.logX).toBe(false)
    const s11 = c.series[0]
    expect(s11.x).toEqual([4, 5, 6])
    expect(s11.y[0]).toBeCloseTo(-20) // |0.1| -> -20 dB
    expect(s11.y[1]).toBeCloseTo(-6.0206) // |0.5j|
    expect(s11.y[2]).toBeCloseTo(0)
  })

  it('every trace keeps the palette color of its position in the list', () => {
    render(<SParamsTab data={DATA} />)
    expect(chart().series.map((s) => s.color)).toEqual([PALETTE[0], PALETTE[2]])
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(chart().series.map((s) => s.color)).toEqual(PALETTE.slice(0, 4))
  })

  it('a sweep without reflection traces starts on its first traces', () => {
    render(<SParamsTab data={{ sparams: [DATA.sparams[1]] }} />)
    expect(ids()).toEqual(['S(1,2)', 'S(2,1)'])
  })

  it('switching the quantity converts the same samples: magnitude, phase (degrees), real, imaginary', () => {
    render(<SParamsTab data={DATA} />)
    const kind = screen.getByLabelText('Plot')
    fireEvent.change(kind, { target: { value: 'mag' } })
    expect(chart().yLabel).toBe('Magnitude')
    expect(chart().series[0].y).toEqual([0.1, 0.5, 1])
    fireEvent.change(kind, { target: { value: 'phase' } })
    expect(chart().yLabel).toBe('Phase (°)')
    expect(chart().series[0].y).toEqual([0, 90, 180])
    fireEvent.change(kind, { target: { value: 'real' } })
    expect(chart().series[0].y).toEqual([0.1, 0, -1])
    fireEvent.change(kind, { target: { value: 'imag' } })
    expect(chart().yLabel).toBe('Imaginary')
    expect(chart().series[0].y).toEqual([0, 0.5, 0])
  })

  it('a missing sample is a gap (null) in the plot', () => {
    render(<SParamsTab data={DATA} />)
    fireEvent.click(screen.getByRole('button', { name: 'Transmission' }))
    expect(ids()).toEqual(['S(2,1)', 'S(1,2)'])
    expect(chart().series[1].y[0]).toBeNull()
  })

  it('quick picks: Reflection, Transmission, All, None', () => {
    render(<SParamsTab data={DATA} />)
    fireEvent.click(screen.getByRole('button', { name: 'None' }))
    expect(ids()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(ids()).toEqual(['S(1,1)', 'S(2,1)', 'S(2,2)', 'S(1,2)'])
    fireEvent.click(screen.getByRole('button', { name: 'Reflection' }))
    expect(ids()).toEqual(['S(1,1)', 'S(2,2)'])
  })

  it('a checkbox adds or removes one trace', () => {
    render(<SParamsTab data={DATA} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'S(2,1)' }))
    expect(ids()).toEqual(['S(1,1)', 'S(2,1)', 'S(2,2)'])
    fireEvent.click(screen.getByRole('checkbox', { name: 'S(1,1)' }))
    expect(ids()).toEqual(['S(2,1)', 'S(2,2)'])
  })

  it('the filter narrows the list (case-insensitive, trimmed) without changing what is plotted', () => {
    render(<SParamsTab data={DATA} />)
    fireEvent.change(screen.getByLabelText('Filter traces'), { target: { value: ' s(2 ' } })
    const list = screen.getByRole('list', { name: 'S-parameter traces' })
    expect([...list.querySelectorAll('label')].map((l) => l.textContent)).toEqual(['S(2,1)', 'S(2,2)'])
    expect(ids()).toEqual(['S(1,1)', 'S(2,2)'])
  })

  it('switching sweeps goes back to the default traces of the new sweep', () => {
    render(<SParamsTab data={DATA} />)
    fireEvent.click(screen.getByRole('button', { name: 'None' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'S(1,1)' }))
    expect(ids()).toEqual(['S(1,1)'])
    fireEvent.change(screen.getByLabelText('Solution'), { target: { value: '1' } })
    expect(ids()).toEqual(['S(1,2)', 'S(2,1)'])
  })

  it('log frequency axis and switching sweeps', () => {
    render(<SParamsTab data={DATA} />)
    fireEvent.click(screen.getByLabelText(/Log frequency axis/))
    expect(chart().logX).toBe(true)
    fireEvent.change(screen.getByLabelText('Solution'), { target: { value: '1' } })
    expect(chart().series[0].x).toEqual([5])
  })
})
