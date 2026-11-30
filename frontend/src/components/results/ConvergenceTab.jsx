import { useMemo, useState } from 'react'
import LineChart from '../LineChart.jsx'
import { cellText, fmt, PALETTE } from '../../utils/results.js'

/**
 * A results table with a header row, each cell formatted with `cellText`.
 *
 * @param {object} props
 * @param {{columns: Array<string>, rows: Array<Array<*>>}} props.table The table to show.
 * @returns {JSX.Element} The scrollable table.
 */
export function Table({ table }) {
  return (
    <div className="sim-table-scroll">
      <table className="sim-table lom-num">
        <thead>
          <tr>
            {table.columns.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, r) => (
            <tr key={r}>
              {row.map((v, i) => (
                <td key={i}>{cellText(v)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Columns that hold a number (or nothing) in every row. The first, usually the pass number, is the x axis. */
function numericColumns(table) {
  return table.columns
    .map((name, i) => ({ name, i }))
    .filter(({ i }) => table.rows.length && table.rows.every((r) => r[i] === null || typeof r[i] === 'number'))
}

/** A criterion's target or last value as AEDT writes it: 4 significant digits, and no exponent for 0.0004. */
const plain = (v) => String(Number(v.toPrecision(4)))

/** The column plotted first: the first delta, error or change column after the x axis, else the second column. */
function defaultY(cols) {
  const delta = cols.find((c, k) => k > 0 && /delta|error|change|diff/i.test(c.name))
  return (delta || cols[1] || cols[0])?.i
}

/** A count as AEDT prints it, with thousands separators, as a number. */
const count = (v) => Number(String(v).replace(/,/g, ''))

/**
 * What the solver profile logs for each adaptive pass, from its "Adaptive Pass N" groups.
 *
 * Two quantities are read: the mesh size, from the first step that counts Tetrahedra (HFSS) or Triangles (Q3D, Q2D),
 * and the Matrix size (unknowns) of the pass's solve. The mesh size differs from the report's "Solved Elements" in
 * AEDT 2025, which leaves out the mesh inside objects that are not solved inside. The two agree only when every volume
 * is solved.
 *
 * @param {Array<object>|undefined} tree The parsed profile tree.
 * @returns {Array<{name: string, byPass: Map<number, number>}>} The quantities found, mesh size first; empty without a
 *   profile.
 */
function passCounts(tree) {
  const mesh = new Map()
  const matrix = new Map()
  let kind = null
  const walk = (node) => {
    const m = /^Adaptive Pass (\d+)( Group)?$/i.exec(String(node?.name ?? '').trim())
    if (m) {
      const pass = Number(m[1])
      for (const step of node.children ?? []) {
        const key = ['Tetrahedra', 'Triangles'].find((k) => step.props?.[k] !== undefined)
        if (key && !mesh.has(pass) && Number.isFinite(count(step.props[key]))) {
          kind = kind ?? key
          mesh.set(pass, count(step.props[key]))
        }
        const size = step.props?.['Matrix size']
        if (size !== undefined && !matrix.has(pass) && Number.isFinite(count(size))) matrix.set(pass, count(size))
      }
      return
    }
    for (const c of node?.children ?? []) walk(c)
  }
  for (const n of tree ?? []) walk(n)
  const quantities = []
  if (mesh.size) quantities.push({ name: kind, byPass: mesh })
  if (matrix.size) quantities.push({ name: 'Matrix size', byPass: matrix })
  return quantities
}

/**
 * The convergence table as shown.
 *
 * AEDT 2025's "Solved Elements" column is dropped; the raw export keeps it. The profile's per-pass counts go next to
 * the pass number, each unless the report already has a mesh-count column (older AEDT writes Tetrahedra) or no pass of
 * the table has that count.
 */
function withPassCounts(raw, profile) {
  if (!raw) return raw
  const keep = raw.columns.map((c, i) => (/^solved elements$/i.test(String(c).trim()) ? -1 : i)).filter((i) => i >= 0)
  let table = raw
  if (keep.length !== raw.columns.length) {
    table = { ...raw, columns: keep.map((i) => raw.columns[i]), rows: raw.rows.map((r) => keep.map((i) => r[i])) }
  }
  const own = new Set(table.columns.map((c) => String(c).trim().toLowerCase()))
  const reportHasIt = (name) => {
    if (own.has(name.toLowerCase())) return true
    if (name === 'Triangles' && own.has('tetrahedra')) return true
    if (name === 'Tetrahedra' && own.has('triangles')) return true
    return false
  }
  const extra = passCounts(profile?.tree).filter(
    (q) => !reportHasIt(q.name) && table.rows.some((r) => q.byPass.has(r[0])))
  if (!extra.length) return table
  return {
    ...table,
    columns: [table.columns[0], ...extra.map((q) => q.name), ...table.columns.slice(1)],
    rows: table.rows.map((r) => [r[0], ...extra.map((q) => q.byPass.get(r[0]) ?? null), ...r.slice(1)]),
  }
}

/** " - converged (last 0.0012)" or " - not converged", or null when AEDT did not say. */
function criterionStatus(criterion) {
  if (criterion.converged !== true && criterion.converged !== false) return null
  const verdict = criterion.converged ? 'converged' : 'not converged'
  const last = typeof criterion.current === 'number' ? ` (last ${plain(criterion.current)})` : ''
  return ` - ${verdict}${last}`
}

/**
 * The adaptive convergence of the setup: the table as AEDT exports it, and any column plotted against the pass.
 *
 * @param {object} props
 * @param {object} props.data The setup's results, with `convergence` (tables, criteria, raw) and `profile`.
 * @returns {JSX.Element} The tab content.
 */
export default function ConvergenceTab({ data }) {
  const tables = data.convergence?.tables || []
  const [t, setT] = useState(0)
  const picked = tables[Math.min(t, tables.length - 1)]
  const table = useMemo(() => withPassCounts(picked, data.profile), [picked, data.profile])
  const cols = useMemo(() => (table ? numericColumns(table) : []), [table])
  const [ySel, setYSel] = useState(null) // column indices, or null for the default
  const [logY, setLogY] = useState(true) // a delta falls by orders of magnitude over the passes

  if (!data.convergence) {
    return <p className="muted">No convergence data was exported for this setup.</p>
  }
  if (!table) {
    return (
      <>
        <p className="muted">The convergence export could not be read as a table; here it is as AEDT wrote it.</p>
        <pre className="results-raw">{data.convergence.raw}</pre>
      </>
    )
  }

  const xCol = cols[0]?.i ?? 0
  const ys = ySel ? ySel.filter((i) => cols.some((c) => c.i === i)) : [defaultY(cols)]
  const xName = table.columns[xCol]
  const series = ys
    .filter((i) => i !== undefined && i !== xCol)
    .map((i, k) => ({
      id: String(i),
      label: table.columns[i],
      color: PALETTE[k % PALETTE.length],
      x: table.rows.map((r) => r[xCol]),
      y: table.rows.map((r) => r[i]),
    }))
  // Each stop criterion AEDT states, such as Max Mag. Delta S < 0.02, is a dashed line on the plot of its own column.
  const criteria = (data.convergence.criteria || []).filter((c) => typeof c.target === 'number')
  const plotted = new Set(series.map((s) => s.label.trim().toLowerCase()))
  const markers = criteria
    .filter((c) => plotted.has(c.name.trim().toLowerCase()))
    .map((c) => ({ label: `stop: ${c.name} = ${plain(c.target)}`, y: c.target }))

  return (
    <div className="results-stack">
      {criteria.length > 0 && (
        <ul className="results-criteria" aria-label="Stop criteria" data-tour="conv-criteria">
          {criteria.map((c, i) => (
            <li key={i}>
              Stop criterion: <strong>{c.name}</strong> below <strong>{plain(c.target)}</strong>
              {criterionStatus(c)}
            </li>
          ))}
        </ul>
      )}
      {tables.length > 1 && (
        <label className="results-field results-inline">
          Table
          <select
            className="sim-input"
            value={t}
            onChange={(e) => {
              setT(Number(e.target.value))
              setYSel(null)
            }}
            data-tour="conv-table"
          >
            {tables.map((tb, i) => (
              <option key={i} value={i}>
                {tb.title || `Table ${i + 1}`}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="results-split">
        <aside className="results-side">
          <strong>Plot against {xName}</strong>
          <ul className="results-list" aria-label="Convergence columns">
            {cols
              .filter((c) => c.i !== xCol)
              .map((c) => (
                <li key={c.i}>
                  <label>
                    <input
                      type="checkbox"
                      checked={ys.includes(c.i)}
                      onChange={(e) => setYSel(e.target.checked ? [...ys, c.i] : ys.filter((i) => i !== c.i))}
                    />
                    {c.name}
                  </label>
                </li>
              ))}
          </ul>
          <label className="results-check" data-tour="conv-log-y">
            <input type="checkbox" checked={logY} onChange={(e) => setLogY(e.target.checked)} /> Log y axis
          </label>
          <p className="sim-hint">Columns with different units share one axis - pick one at a time for a clean scale.</p>
        </aside>
        <div className="results-main">
          <LineChart
            series={series}
            xLabel={xName}
            yLabel={series.length === 1 ? series[0].label : ''}
            logY={logY}
            markers={markers}
            padX={0.06}
            xFormat={(v) => (Number.isInteger(v) ? String(v) : fmt(v, 3))}
          />
        </div>
      </div>
      <div data-tour="conv-table-data">
        <Table table={table} />
      </div>
      <details className="sim-log" data-tour="conv-raw">
        <summary>Raw export</summary>
        <pre className="results-raw">{data.convergence.raw}</pre>
      </details>
    </div>
  )
}
