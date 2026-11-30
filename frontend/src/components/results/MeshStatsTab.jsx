import { cellText } from '../../utils/results.js'
import { Table } from './ConvergenceTab.jsx'

/**
 * Mesh statistics as AEDT exported them.
 *
 * The last row of each table, which is the final adaptive pass, is also shown as cards.
 *
 * @param {object} props
 * @param {object} props.data The setup's results, with `mesh_stats` holding `tables` and the `raw` export.
 * @returns {JSX.Element} The tab content.
 */
export default function MeshStatsTab({ data }) {
  const stats = data.mesh_stats
  if (!stats) return <p className="muted">No mesh statistics were exported for this setup.</p>
  const tables = stats.tables || []
  return (
    <div className="results-stack">
      {tables.length === 0 && (
        <p className="muted">The mesh statistics could not be read as a table; here they are as AEDT wrote them.</p>
      )}
      {tables.map((tb, i) => {
        const last = tb.rows[tb.rows.length - 1]
        return (
          <section key={i} className="results-block">
            {tb.title && <h3>{tb.title}</h3>}
            {last && (
              <div className="results-cards" aria-label="Final pass" data-tour="meshstats-cards">
                {tb.columns.map((c, k) => (
                  <div key={k} className="results-card">
                    <span className="results-card-label">{c}</span>
                    <span className="results-card-value">
                      {cellText(last[k])}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <Table table={tb} />
          </section>
        )
      })}
      <details className="sim-log" open={tables.length === 0} data-tour="meshstats-raw">
        <summary>Raw export</summary>
        <pre className="results-raw">{stats.raw}</pre>
      </details>
    </div>
  )
}
