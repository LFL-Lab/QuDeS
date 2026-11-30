import { ExternalLink } from 'lucide-react'

const MB_PER_GB = 1024

/** Whether a reference table row lists `partition` in its partition column (a comma-separated list). */
function onPartition(row, col, partition) {
  if (col == null || !partition) return false
  return String(row[col]).split(',').map((s) => s.trim()).includes(partition)
}

const gb = (mb) => (mb == null ? '?' : `${Math.round(mb / MB_PER_GB)} GB`)

/**
 * The cluster's resources card.
 *
 * It first lists the nodes of the user's partitions as the cluster describes them (architecture, cores, memory, GPUs
 * and what is in use now), then the site config's reference tables (hpc.resources) when it has any. Rows on the chosen
 * partition are highlighted.
 *
 * @param {object} props
 * @param {object|null} props.resources the site config's hpc.resources: `title`, `summary`, `tables`, `source`,
 *   `updated`.
 * @param {{name: string, purpose: string}[]} props.partitions the partitions, for a table marked `partitions`.
 * @param {string} props.partition the chosen partition.
 * @param {object[]|null} [props.nodes] the nodes of the user's partitions, read after login.
 * @param {string} [props.nodesError] why the nodes could not be read.
 * @param {string} [props.title] the card title when the resources give none.
 * @returns {JSX.Element|null} nothing when there is nothing to show.
 */
export default function HpcResources({ resources, partitions, partition, nodes = null, nodesError = '', title = 'Cluster resources' }) {
  const tables = resources?.tables || []
  if (!tables.length && !nodes?.length && !resources?.summary && !nodesError) return null
  return (
    <details className="hpc-card hpc-resources">
      <summary>
        <strong>{resources?.title || title}</strong>
        <span className="muted"> - partitions, nodes and GPUs</span>
      </summary>
      {resources?.summary && <p className="sim-hint">{resources.summary}</p>}
      {nodesError && (
        <p className="sim-hint">
          The nodes of your partitions could not be read from the cluster: {nodesError}
          {/not found/i.test(nodesError) && ' - the HPC server does not offer this; restart it to list them.'}
        </p>
      )}
      {nodes?.length > 0 && (
        <section className="hpc-res-table">
          <h3>Nodes of your partitions (from the cluster, now)</h3>
          <div className="sim-table-scroll">
            <table className="sim-table" aria-label="Nodes of your partitions">
              <thead>
                <tr>
                  <th>Node</th>
                  <th>Partitions</th>
                  <th>CPU</th>
                  <th>Cores free / total</th>
                  <th>Memory free / total</th>
                  <th>GPUs (in use)</th>
                  <th>Features</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => (
                  <tr key={n.name} className={n.partitions.includes(partition) ? 'hpc-res-hit' : ''}>
                    <td className="mono">{n.name}</td>
                    <td>{n.partitions.join(', ')}</td>
                    <td>{n.arch}</td>
                    <td>{n.cpus == null ? '?' : `${n.cpus - (n.cpus_alloc || 0)} / ${n.cpus}`}</td>
                    <td>{n.memory_mb == null ? '?' : `${gb(n.memory_mb - (n.memory_alloc_mb || 0))} / ${gb(n.memory_mb)}`}</td>
                    <td>
                      {n.gpus.length ? n.gpus.map((g) => `${g.count} × ${g.type || 'GPU'}`).join(', ') : '-'}
                      {n.gpus.length > 0 && ` (${n.gpus_alloc || 0} in use)`}
                    </td>
                    <td>{n.features.join(', ')}</td>
                    <td>{n.state.toLowerCase()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {tables.map((t, i) => (
        <section key={i} className="hpc-res-table">
          <h3>{t.title}</h3>
          <div className="sim-table-scroll">
            <table className="sim-table">
              {t.partitions ? (
                <>
                  <thead>
                    <tr>
                      <th>Partition</th>
                      <th>Purpose</th>
                    </tr>
                  </thead>
                  <tbody>
                    {partitions.map((q) => (
                      <tr key={q.name} className={q.name === partition ? 'hpc-res-hit' : ''}>
                        <td className="mono">{q.name}</td>
                        <td>{q.purpose}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              ) : (
                <>
                  <thead>
                    <tr>
                      {t.columns.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {t.rows.map((row, r) => (
                      <tr key={r} className={onPartition(row, t.partition_column, partition) ? 'hpc-res-hit' : ''}>
                        {row.map((v, c) => (
                          <td key={c}>{String(v)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </>
              )}
            </table>
          </div>
          {t.note && <p className="sim-hint">{t.note}</p>}
        </section>
      ))}
      <p className="sim-hint">
        {partition && <>Highlighted: rows on the <code>{partition}</code> partition. </>}
        {resources?.source && (
          <a href={resources.source} target="_blank" rel="noreferrer">
            Source <ExternalLink size={11} />
          </a>
        )}
        {resources?.updated && <span className="muted"> (last updated {resources.updated})</span>}
      </p>
    </details>
  )
}
