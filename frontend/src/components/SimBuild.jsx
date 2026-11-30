import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, CheckCircle2, FolderOpen, Loader2, Server, Square, XCircle } from 'lucide-react'
import { api } from '../api/client.js'
import SaveSimulationButton from './SaveSimulation.jsx'
import './SimBuild.css'

const DESIGN_LABELS = {
  maxwell: 'Maxwell 3D',
  q3d: 'Q3D',
  eigenmode: 'HFSS Eigenmode',
  drivenmodal: 'HFSS Driven Modal',
  driventerminal: 'HFSS Driven Terminal',
}

const STATUS_TEXT = {
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
  cancelled: 'Canceled',
  lost: 'No longer tracked',
}

// Magnitudes outside [SMALL, LARGE) are written in exponential notation.
const SMALL_MAGNITUDE = 1e-3
const LARGE_MAGNITUDE = 1e6

/** A number with `digits` significant digits, in exponential notation when very small or large, or '—' when missing. */
function fmtNum(v, digits = 4) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—'
  const magnitude = Math.abs(v)
  if (magnitude !== 0 && (magnitude < SMALL_MAGNITUDE || magnitude >= LARGE_MAGNITUDE)) return v.toExponential(3)
  return Number(v.toPrecision(digits)).toString()
}

/** The last part of a Windows or POSIX path. */
function fileName(path) {
  return path.split(/[\\/]/).pop()
}

/** A link-styled button that shows a file in the file manager, labeled with the file name unless `label` is given. */
function RevealButton({ path, label }) {
  if (!path) return null
  return (
    <button
      type="button"
      className="link-btn sim-path"
      onClick={() => api.sim.reveal(path).catch(() => {})}
      title={`Show in the file manager: ${path}`}
    >
      <FolderOpen size={13} />
      {label || fileName(path)}
    </button>
  )
}

/** A square or rectangular matrix with named rows and columns; the diagonal is highlighted. */
function Matrix({ names, rows, colNames }) {
  const cols = colNames || names
  return (
    <div className="sim-table-scroll">
      <table className="sim-table sim-matrix">
        <thead>
          <tr>
            <th />
            {cols.map((n) => (
              <th key={n}>{n}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={names[i] ?? i}>
              <th>{names[i] ?? i + 1}</th>
              {row.map((v, j) => (
                <td key={j} className={i === j ? 'diag' : undefined}>
                  {fmtNum(v)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The per-entry convergence check of a Q3D capacitance matrix: every C(i, j), the diagonal included. */
function Convergence({ c }) {
  const failing = c.elements.filter((el) => !el.converged)
  const ok = c.all_converged
  return (
    <div className={'sim-result-block sim-conv' + (ok ? ' ok' : ' bad')}>
      <h5>
        {ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />} Matrix convergence:{' '}
        {c.checkable ? `${c.n_converged} / ${c.n_total} within ${c.target_percent}%` : 'needs ≥ 2 passes'}
      </h5>
      <p className="sim-hint">
        Largest change of each C(i, j) over the last {c.window} pass step{c.window > 1 ? 's' : ''}; {c.passes} of max{' '}
        {c.max_passes} passes run{c.hit_max_passes ? ' - hit the maximum, consider raising it' : ''}.
      </p>
      <details open={!ok}>
        <summary>{failing.length ? `${failing.length} not converged` : 'All elements'} (worst first)</summary>
        <div className="sim-table-scroll">
          <table className="sim-table sim-conv-table">
            <thead>
              <tr>
                <th>Element</th>
                <th>Value ({c.unit})</th>
                <th>Δ (%)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {c.elements.map((el) => (
                <tr key={el.nets.join('|')} className={el.converged ? '' : 'bad'}>
                  <td>
                    C({el.nets[0]}, {el.nets[1]})
                  </td>
                  <td>{fmtNum(el.value)}</td>
                  <td>{fmtNum(el.delta_percent, 3)}</td>
                  <td>{el.converged ? '✓' : '✗'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

/** The Touchstone files of a setup result, which reports either a list or a single file. */
function touchstoneFiles(r) {
  if (r.touchstones) return r.touchstones
  return r.touchstone ? [r.touchstone] : []
}

/**
 * The results of one setup: its modes and EPR, its capacitance matrix with convergence and charges, and its
 * S-parameter files.
 */
function SetupResults({ r }) {
  return (
    <>
      {r.ports_only && (
        <p className="sim-hint">
          Ports only: the port solutions (Zo, gamma) are in AEDT - no S-parameters, so no Touchstone file.
        </p>
      )}
      {r.modes?.length > 0 && (
        <table className="sim-table sim-modes">
          <thead>
            <tr>
              <th>Mode</th>
              <th>Frequency (GHz)</th>
              <th>Q</th>
            </tr>
          </thead>
          <tbody>
            {r.modes.map((m) => (
              <tr key={m.mode}>
                <td>{m.mode}</td>
                <td>{fmtNum(m.freq_ghz, 6)}</td>
                <td>{fmtNum(m.q, 4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {r.epr && (
        <div className="sim-result-block">
          <h5>Energy participation (pyEPR)</h5>
          <p className="sim-hint">
            Dressed frequencies (MHz): {r.epr.f_nd_mhz.map((f) => fmtNum(f, 6)).join(', ')}
          </p>
          <p className="sim-hint">χ matrix (MHz):</p>
          <Matrix names={r.epr.f_nd_mhz.map((_, i) => `mode ${i}`)} rows={r.epr.chi_nd_mhz} />
        </div>
      )}

      {r.convergence && <Convergence c={r.convergence} />}

      {r.capacitance?.matrix && (
        <div className="sim-result-block">
          <h5>Capacitance matrix ({r.capacitance.unit})</h5>
          <Matrix names={r.capacitance.nets} rows={r.capacitance.matrix} />
          <span className="sim-cap-actions">
            <RevealButton path={r.capacitance.file} />
          </span>
        </div>
      )}
      {r.charges && (
        <div className="sim-result-block">
          <h5>Net charges Q = C·V ({r.charges.unit})</h5>
          <div className="sim-table-scroll">
            <table className="sim-table sim-charges">
              <thead>
                <tr>
                  <th>Net</th>
                  <th>Voltage (V)</th>
                  <th>Charge ({r.charges.unit})</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(r.charges.values).map(([net, q]) => (
                  <tr key={net}>
                    <th>{net}</th>
                    <td>{fmtNum(r.charges.voltages[net])}</td>
                    <td>{fmtNum(q)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {r.capacitance && !r.capacitance.matrix && <RevealButton path={r.capacitance.file} label="Capacitance export" />}
      {touchstoneFiles(r).map((f) => (
        <p key={f} className="sim-hint">
          S-parameters: <RevealButton path={f} />
        </p>
      ))}
    </>
  )
}

/** The results of one AEDT design: one block per setup when it has several, then its nets, ports and junctions. */
function DesignResult({ kind, r }) {
  return (
    <div className={'sim-result' + (r.ok ? '' : ' failed')}>
      <div className="sim-result-head">
        {r.ok ? <CheckCircle2 size={15} className="ok" /> : <XCircle size={15} className="bad" />}
        <strong>{r.design_name}</strong>
        <span className="muted">{DESIGN_LABELS[kind]}</span>
      </div>
      {!r.ok && <p className="sim-result-error">{r.error}</p>}

      {r.setups?.length > 1 ? (
        r.setups.map((one) => (
          <div key={one.setup} className="sim-setup-result" data-setup={one.setup}>
            <h5>
              Setup {one.setup}
              {one.sweeps && (
                <span className="muted">
                  {' '}· {one.sweeps.length ? `sweeps: ${one.sweeps.join(', ')}` : 'no sweep'}
                  {one.ports_only ? ' · ports only' : ''}
                </span>
              )}
            </h5>
            <SetupResults r={one} />
          </div>
        ))
      ) : (
        <SetupResults r={r} />
      )}

      {r.nets && (
        <p className="sim-hint">
          Nets: ground = {r.nets.ground.join(', ')}
          {r.nets.signals.length > 0 && <>; signals: {r.nets.signals.map((s) => s.net).join(', ')}</>}
        </p>
      )}
      {r.ports?.length > 0 && <p className="sim-hint">Ports: {r.ports.join(', ')}</p>}
      {r.junctions?.length > 0 && (
        <p className="sim-hint">Junctions: {r.junctions.map((j) => `${j.sheet} (${j.lj_var})`).join(', ')}</p>
      )}
      {r.excitations?.length > 0 && <p className="sim-hint">Excitations: {r.excitations.join(', ')}</p>}
    </div>
  )
}

/**
 * The "Build & results" tab of the Simulate page: the live job status and log, then the results of each design.
 *
 * @param {object} props
 * @param {object|null} props.job the build job, with its status, log, paths and result.
 * @param {string} [props.error] an error to show above everything.
 * @param {object|null} props.gdsResult what a GDS export wrote: its path, layers and junctions.
 * @param {string[]} props.blockers problems that must be fixed before building.
 * @param {() => void} props.onCancel cancels the running job.
 */
export default function SimBuild({ job, error, gdsResult, blockers, onCancel }) {
  const logRef = useRef(null)
  const logLen = job?.log.length ?? 0

  // Keep the newest log line in view.
  useEffect(() => {
    const logElement = logRef.current
    if (logElement) logElement.scrollTop = logElement.scrollHeight
  }, [logLen])

  const result = job?.result
  const running = job?.status === 'running'

  return (
    <div className="sim-build">
      {blockers.length > 0 && (
        <div className="sim-build-blockers">
          <AlertTriangle size={15} />
          <span>Fix these before building: {blockers.join('; ')}.</span>
        </div>
      )}
      {error && <p className="sim-notice sim-notice-error">{error}</p>}

      {gdsResult && (
        <p className="sim-notice sim-notice-ok">
          GDS written: <RevealButton path={gdsResult.path} />, {Object.keys(gdsResult.layers).length} layer(s),{' '}
          {gdsResult.junctions.length} junction(s)
        </p>
      )}

      {!job && !gdsResult && (
        <p className="sim-hint">
          <strong>Build</strong> writes the GDS and creates the chosen simulation's design in the AEDT project
          (setups, meshes, ports, junctions) without solving. <strong>Build &amp; run</strong> also solves it and collects
          the results here. Building another simulation later adds its design to the same project.
          The build uses the geometry as currently shown, including boolean edits.
        </p>
      )}

      {job && (
        <>
          <div className="sim-job-head">
            <span className={`sim-job-status ${job.status}`}>
              {running ? <Loader2 size={14} className="spin" /> : null}
              {STATUS_TEXT[job.status] || job.status}
            </span>
            <span className="muted">
              {job.action === 'build_run' ? 'Build & run' : 'Build'} · {fmtNum(job.elapsed_s, 4)} s
            </span>
            {running && (
              <button type="button" className="btn btn-small" onClick={onCancel} data-tour="sim-cancel">
                <Square size={13} /> Cancel
              </button>
            )}
            <SaveSimulationButton kinds={['em.aedt']} disabled={running} />
            <span className="sim-job-paths">
              <RevealButton path={job.paths?.aedt} />
              <RevealButton path={job.paths?.gds} />
              {!running && job.paths?.aedt && (
                <Link className="btn btn-small" to={`/hpc?aedt=${encodeURIComponent(job.paths.aedt)}`}
                  title="Solve this project on the cluster (Slurm)">
                  <Server size={13} /> Run on HPC
                </Link>
              )}
            </span>
          </div>

          {result && !result.ok && result.error && (
            <div className="sim-result failed">
              <p className="sim-result-error">{result.error}</p>
            </div>
          )}
          {result?.warnings?.length > 0 && (
            <ul className="sim-warnings">
              {result.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
          {result?.designs && (
            <div className="sim-results">
              {Object.entries(result.designs).map(([kind, r]) => (
                <DesignResult key={kind} kind={kind} r={r} />
              ))}
            </div>
          )}

          <details className="sim-log" open={running || (result && !result.ok)}>
            <summary>Log ({job.log.length} lines)</summary>
            <pre ref={logRef}>{job.log.join('\n')}</pre>
          </details>
        </>
      )}
    </div>
  )
}
