import { AlertTriangle, Download, Loader2, Play } from 'lucide-react'

// The small pieces every scqubits analysis tab is built from: labeled fields, a run button, the error banner and the
// result section. The hook that runs one backend call lives in hooks/useScqAnalysis.js.

/**
 * A labeled text input of a scqubits tab.
 *
 * @param {object} props
 * @param {string} props.label the visible label, and the accessible name unless `aria` is given.
 * @param {string} [props.unit] a unit shown after the input.
 * @param {string} props.value the text in the input.
 * @param {(value: string) => void} props.onChange receives the new text.
 * @param {string} [props.aria] accessible name of the input.
 * @param {boolean} [props.narrow] whether the field takes the narrow width.
 * @param {string} [props.type] the input type.
 * @param {string} [props.title] tooltip of the field.
 */
export function Field({ label, unit, value, onChange, aria, narrow = true, type = 'text', title }) {
  return (
    <label className={'hb-field' + (narrow ? ' narrow' : '')} title={title}>
      <span className="muted">{label}</span>
      <span className="hb-field-input">
        <input className="sim-input" type={type} value={value} onChange={(e) => onChange(e.target.value)} aria-label={aria || label} spellCheck={false} />
        {unit && <span className="sim-unit">{unit}</span>}
      </span>
    </label>
  )
}

/**
 * A labeled select of a scqubits tab.
 *
 * @param {object} props
 * @param {string} props.label the visible label, and the accessible name unless `aria` is given.
 * @param {string} props.value the chosen option's value.
 * @param {(value: string) => void} props.onChange receives the chosen value.
 * @param {Array<{value: string, label: string}>} props.options the choices.
 * @param {string} [props.aria] accessible name of the select.
 * @param {boolean} [props.narrow] whether the field takes the narrow width.
 * @param {string} [props.title] tooltip of the field.
 */
export function Select({ label, value, onChange, options, aria, narrow = false, title }) {
  return (
    <label className={'hb-field' + (narrow ? ' narrow' : '')} title={title}>
      <span className="muted">{label}</span>
      <select className="sim-input" value={value} onChange={(e) => onChange(e.target.value)} aria-label={aria || label}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  )
}

/**
 * A labeled checkbox of a scqubits tab.
 *
 * @param {object} props
 * @param {string} props.label text after the box.
 * @param {boolean} props.checked whether the box is ticked.
 * @param {(checked: boolean) => void} props.onChange receives the new state.
 * @param {string} [props.title] tooltip of the checkbox.
 */
export function Check({ label, checked, onChange, title }) {
  return (
    <label className="scq-check" title={title}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {label}
    </label>
  )
}

/**
 * The button that starts an analysis, with a spinner while it runs.
 *
 * @param {object} props
 * @param {() => void} props.onClick starts the run.
 * @param {boolean} props.running whether the run is in progress; the button is disabled meanwhile.
 * @param {boolean} [props.disabled] disables the button.
 * @param {React.ReactNode} props.children the button text.
 * @param {boolean} [props.small] a small secondary button instead of the primary one.
 */
export function RunButton({ onClick, running, disabled, children, small = false }) {
  return (
    <button type="button" className={'btn ' + (small ? 'btn-small' : 'btn-primary')} onClick={onClick} disabled={disabled || running}>
      {running ? <Loader2 size={small ? 14 : 15} className="spin" /> : <Play size={small ? 14 : 15} />} {children}
    </button>
  )
}

/**
 * A small button that downloads a result as a CSV file.
 *
 * @param {object} props
 * @param {() => void} props.onClick writes the file.
 * @param {React.ReactNode} [props.children] the button text.
 * @param {string} [props.title] tooltip of the button.
 */
export function CsvButton({ onClick, children = 'CSV', title = 'Download the numbers as a CSV file' }) {
  return (
    <button type="button" className="btn btn-small" onClick={onClick} title={title}>
      <Download size={14} /> {children}
    </button>
  )
}

/**
 * The error of a failed analysis, with a button that selects the component the error names.
 *
 * @param {object} props
 * @param {object} [props.state] the analysis state; nothing renders unless its status is 'error'.
 * @param {(id: string) => void} [props.onSelectPart] selects a component of the sheet.
 */
export function ErrorBanner({ state, onSelectPart }) {
  if (state?.status !== 'error') return null
  return (
    <div className="banner banner-error" role="alert">
      <AlertTriangle size={16} /> {state.error}
      {state.component && onSelectPart && (
        <button type="button" className="btn btn-small" onClick={() => onSelectPart(state.component)}>
          Show {state.component}
        </button>
      )}
    </div>
  )
}

/**
 * The section a tab shows its result in.
 *
 * Once the sheet has changed since the result, the section is faded and says so.
 *
 * @param {object} props
 * @param {string} props.label accessible name of the section.
 * @param {boolean} props.stale whether the sheet changed since the result.
 * @param {string} [props.why] the sentence that says the result is out of date.
 * @param {string} props.again what to press to bring the result up to date, for example "Run again.".
 * @param {string} [props.testId] the section's data-testid.
 * @param {React.ReactNode} props.children the result.
 */
export function ResultSection({ label, stale, why = 'The schematic changed since this result.', again, testId, children }) {
  return (
    <section className={'scq-results' + (stale ? ' stale' : '')} aria-label={label} data-testid={testId}>
      {stale && <p className="muted">{`${why} ${again}`}</p>}
      {children}
    </section>
  )
}

/**
 * A plain results table.
 *
 * @param {object} props
 * @param {Array<{key: string, label: string, render?: (row: object, index: number) => React.ReactNode}>} props.columns
 *   the columns; without `render` a cell shows `row[key]`.
 * @param {Array<object>} props.rows the rows, keyed by `row.key` when present.
 * @param {string} [props.testId] the table's data-testid.
 * @param {string} [props.caption] a caption above the table.
 */
export function DataTable({ columns, rows, testId, caption }) {
  return (
    <div className="sim-table-scroll">
      <table className="sim-table" data-testid={testId}>
        {caption && <caption className="muted">{caption}</caption>}
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={row.key ?? i}>
              {columns.map((c) => (
                <td key={c.key}>{c.render ? c.render(row, i) : row[c.key]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
