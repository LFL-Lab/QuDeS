// The GDS grid control, shared by the Design tab and GDS 4 Fab (utils/gdsGrid.js).
//
// A select picks one database unit or a two-step snap, and number boxes in nanometers hold the steps. A value that is
// not valid (a coarse step that is not a whole multiple of the fine one, a step of 0) is kept in its box with the
// reason beside it, and the grid stays as it was until the boxes hold a valid one.

import { useEffect, useState } from 'react'
import { DEFAULT_UNIT_UM, TWO_STEP_DEFAULT_UM, gridError, gridLabel, nm } from '../utils/gdsGrid.js'

const SINGLE = 'single'
const TWO_STEP = 'two'

/**
 * The GDS grid: one unit, or a coarse and a fine step.
 *
 * @param {object} props
 * @param {number[]} props.steps the grid in use (um, coarsest first)
 * @param {Function} props.onChange receives the new steps (um), always valid
 * @param {number} [props.defaultUnitUm=DEFAULT_UNIT_UM] the single unit a design gets when nothing is set (um)
 * @param {string} [props.title] the tooltip of the whole control
 */
export default function GdsGridControl({ steps, onChange, defaultUnitUm = DEFAULT_UNIT_UM, title }) {
  const mode = steps.length === 2 ? TWO_STEP : SINGLE
  const [texts, setTexts] = useState(steps.map(nm))
  const [problem, setProblem] = useState(null)
  const key = steps.join(',')
  useEffect(() => {
    setTexts(steps.map(nm))
    setProblem(null)
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps

  function chooseMode(next) {
    if (next === mode) return
    const fine = steps.at(-1)
    onChange(next === TWO_STEP ? [...TWO_STEP_DEFAULT_UM] : [fine])
  }

  function edit(index, text) {
    const nextTexts = texts.map((t, i) => (i === index ? text : t))
    setTexts(nextTexts)
    const values = nextTexts.map((t) => (t.trim() === '' ? NaN : Number(t) / 1000))
    const error = values.some((v) => !Number.isFinite(v)) ? 'Enter a number of nanometers' : gridError(values)
    setProblem(error)
    if (!error) onChange(values)
  }

  const names = mode === TWO_STEP ? ['Coarse step (nm)', 'Fine step (nm)'] : ['Database unit (nm)']
  return (
    <span
      className="layout-chip gds-grid-control"
      role="group"
      aria-label="GDS grid"
      title={title ?? `GDS grid: ${gridLabel(steps)}. The default is one ${nm(defaultUnitUm)} nm unit; a two-step snap puts every coordinate on the coarse grid, then the fine one, and the fine step is the GDS database unit.`}
    >
      GDS grid
      <select className="sim-input" aria-label="GDS grid kind" value={mode} onChange={(e) => chooseMode(e.target.value)}>
        <option value={SINGLE}>One unit</option>
        <option value={TWO_STEP}>Two-step snap</option>
      </select>
      {names.map((name, i) => (
        <input
          key={name}
          className="sim-input"
          type="text"
          inputMode="decimal"
          aria-label={name}
          placeholder={mode === TWO_STEP ? nm(TWO_STEP_DEFAULT_UM[i]) : nm(defaultUnitUm)}
          value={texts[i] ?? ''}
          onChange={(e) => edit(i, e.target.value)}
          style={{ width: '4.5em' }}
        />
      ))}
      {problem ? (
        <span className="lp-error" role="alert">{problem}</span>
      ) : (
        <span className="muted" aria-label="GDS grid in use">{gridLabel(steps)}</span>
      )}
    </span>
  )
}
