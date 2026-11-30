import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useInRouterContext } from 'react-router-dom'
import { AlertTriangle, Download, Loader2, Target, X } from 'lucide-react'
import { api } from '../api/client.js'
import { apiErrorText } from '../api/errors.js'
import { visibleInterval } from '../utils/visibleInterval.js'
import { emptyDoc } from '../utils/layoutDoc.js'
import './GdsImportDialog.css'
import './SquaddsDialog.css'

const SYMBOL = { f_q: 'f_q', alpha: 'α', f_r: 'f_r', kappa: 'κ', g: 'g' }
// The components whose sizes a SQuADDS design can set, and which part of the design sizes them.
const SIZEABLE = { TransmonCross: 'qubit', CoupledLineTee: 'coupler' }
// How often the status is polled while the backend is busy (ms).
const POLL_MS = 800

/**
 * A number for the results table: 4 significant digits, or exponent form when very large or small.
 *
 * @param {number|null|undefined} v The value.
 * @param {number} [digits=4] Significant digits.
 * @returns {string} The text, or an en dash when there is no value.
 */
export function fmt(v, digits = 4) {
  if (v === null || v === undefined || Number.isNaN(v)) return '–'
  const a = Math.abs(v)
  if (a !== 0 && (a >= 1e5 || a < 1e-3)) return v.toExponential(2)
  return String(Number(v.toPrecision(digits)))
}

/**
 * The Design tab link that opens this dialog with `targets` filled in.
 *
 * The Schematic tab uses it to hand over a designed transmon's E01 and anharmonicity, as in
 * /design?squadds=1&qubit_frequency_GHz=...
 *
 * @param {Object<string, number>} targets The target values; values that are not finite are left out.
 * @returns {string}
 */
export function squaddsHref(targets) {
  const q = new URLSearchParams({ squadds: '1' })
  for (const [k, v] of Object.entries(targets ?? {})) {
    if (Number.isFinite(v)) q.set(k, String(Number(v.toPrecision(6))))
  }
  return `/design?${q}`
}

/**
 * The targets of a squaddsHref link.
 *
 * @param {string} search The location's query string.
 * @returns {Object<string, number>|null} The targets, or null when the link is not one.
 */
export function targetsFromSearch(search) {
  const q = new URLSearchParams(search ?? '')
  if (q.get('squadds') !== '1') return null
  const targets = {}
  for (const [k, v] of q.entries()) {
    if (k !== 'squadds' && v !== '' && Number.isFinite(Number(v))) targets[k] = Number(v)
  }
  return targets
}

/**
 * A link to the Design tab's "From targets" dialog, as a router Link when inside a router.
 *
 * @param {object} props
 * @param {Object<string, number>} props.targets The targets to fill in.
 * @param {React.ReactNode} props.children The link's content.
 */
export function SquaddsLink({ targets, children, ...rest }) {
  const href = squaddsHref(targets)
  if (useInRouterContext()) return <Link to={href} {...rest}>{children}</Link>
  return <a href={href} {...rest}>{children}</a>
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`

// A relative error as a signed percentage, or '' when there is none.
function pct(error) {
  if (error === null || error === undefined) return ''
  const sign = error >= 0 ? '+' : ''
  return `${sign}${(error * 100).toFixed(1)} %`
}

// The rows of a query result, the interpolated design first when there is one.
function resultRows(result, markInterpolated) {
  if (!result.interpolated) return [...result.rows]
  const interpolated = markInterpolated ? { ...result.interpolated, interpolated: true } : result.interpolated
  return [interpolated, ...result.rows]
}

// The few sizes that tell designs apart, from the design's shape (library.design_of).
function geometry(design) {
  const out = []
  if (design.qubit?.cross_length) out.push(['cross', design.qubit.cross_length])
  const claw = design.qubit?.claw ?? design.claw
  if (claw?.claw_length) out.push(['claw', claw.claw_length])
  if (design.coupler?.options?.coupling_length) out.push(['coupling', design.coupler.options.coupling_length])
  if (design.resonator?.total_length) out.push(['meander', design.resonator.total_length])
  return out
}

// A Qiskit Metal length such as "123.456789um" shortened to 4 significant digits in µm. Anything else is kept as is.
function shortLength(v) {
  const m = /^([-+0-9.eE]+)\s*um$/.exec(String(v))
  return m ? `${Number(Number(m[1]).toPrecision(4))} µm` : String(v)
}

// The database download: its progress while it runs, else the offer to download it.
function DatabaseState({ status, onDownload, onCancel }) {
  const dl = status.download ?? {}
  if (dl.state === 'running') {
    return (
      <div className="sq-download" role="status" aria-label="Download progress">
        <span>
          <Loader2 className="spin" size={14} aria-hidden="true" /> Downloading {dl.file ?? 'the database'}: {mb(dl.done_bytes ?? 0)} of {mb(dl.total_bytes ?? 0)}
        </span>
        <progress max={dl.total_bytes || 1} value={dl.done_bytes ?? 0} />
        <button type="button" className="btn btn-small" onClick={onCancel}>Cancel</button>
      </div>
    )
  }
  return (
    <div className="sq-download">
      <p>
        The SQuADDS database (simulated TransmonCross qubits and quarter-wave resonators, {mb(status.download_bytes)}) is not on
        this computer yet. It is downloaded once, from the Hugging Face Hub, into <code>{status.dataset_dir}</code>.
      </p>
      {dl.state === 'error' && <p className="lp-error" role="alert">The download failed: {dl.error}</p>}
      {dl.state === 'cancelled' && <p className="muted">The download was canceled.</p>}
      <button type="button" className="btn btn-primary" onClick={onDownload}>
        <Download size={15} aria-hidden="true" /> Download the database
      </button>
    </div>
  )
}

// The closest designs, each with its parameters and their errors from the targets, one row to choose.
function Results({ result, system, targets, choice, onChoose }) {
  const keys = system?.targets ?? []
  const rows = resultRows(result, true)
  return (
    <table className="sq-table" aria-label="Closest designs">
      <thead>
        <tr>
          <th aria-label="Choose" />
          <th>Design</th>
          {keys.map((k) => (
            <th key={k}>
              {SYMBOL[targets[k]?.symbol] ?? k} ({targets[k]?.unit})
            </th>
          ))}
          <th>L_j (nH)</th>
          <th>Geometry</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className={choice === r.id ? 'sq-chosen' : ''} onClick={() => onChoose(r.id)}>
            <td>
              <input type="radio" name="sq-choice" aria-label={`Choose design ${r.id}`} checked={choice === r.id} onChange={() => onChoose(r.id)} />
            </td>
            <td>{r.interpolated ? <strong title={r.method}>Interpolated</strong> : `#${r.id}`}</td>
            {keys.map((k) => (
              <td key={k}>
                {r.interpolated ? (
                  <span className="muted" title="Scaled onto the targets: not simulated">≈ {fmt(result.targets[k])}</span>
                ) : (
                  <>
                    {fmt(r.params?.[k])} <small className="muted">{pct(r.error?.[k])}</small>
                  </>
                )}
              </td>
            ))}
            <td>{fmt(r.design?.Lj_nH ?? r.params?.Lj_nH)}</td>
            <td className="sq-geom">
              {geometry(r.design ?? {}).map(([name, v]) => `${name} ${shortLength(v)}`).join(', ')}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

// Whether the chosen design has the part that sizes the selected component: a qubit (or its claw) for a
// TransmonCross, a coupler for a CoupledLineTee.
function canSize(selected, chosen) {
  const part = SIZEABLE[selected.component]
  if (part === 'qubit') return chosen.design.qubit || chosen.design.claw
  return chosen.design.coupler
}

// The targets outside the database's range, each with that range.
function outsideText(result, targets) {
  return result.outside
    .map((k) => `${targets[k]?.label} (${fmt(result.ranges[k][0])} to ${fmt(result.ranges[k][1])} ${targets[k]?.unit})`)
    .join(', ')
}

/**
 * The Design tab's "From targets" dialog.
 *
 * The user types the qubit or resonator parameters they want and sees the SQuADDS designs closest to them, simulated
 * geometries with their Hamiltonian parameters, plus the one SQuADDS interpolates. The chosen one goes into the design
 * as new components, or as the sizes of the selected TransmonCross or CoupledLineTee. SQuADDS designs are Qiskit Metal
 * components, so from another tool's design the dialog starts a Qiskit Metal one. The database is downloaded once,
 * when the user asks, into the app's data folder (backend/services/squadds).
 *
 * @param {object} props
 * @param {boolean} props.open Whether the dialog is shown.
 * @param {() => void} props.onClose Closes it.
 * @param {object} props.doc The Design tab's document.
 * @param {{id: string, component: string}|null} [props.selected=null] The selected component.
 * @param {string|null} [props.chip=null] The chip of a stack that new components go on.
 * @param {Object<string, number>|null} [props.initialTargets=null] Targets to fill in.
 * @param {(doc: object, notes: string[], ids: string[]) => void} props.onDone Receives the new document, its notes and
 *   the ids of the components added or sized.
 */
export default function SquaddsDialog({ open, onClose, doc, selected = null, chip = null, initialTargets = null, onDone }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const [system, setSystem] = useState('qubit_cavity')
  const [values, setValues] = useState({})
  const [numTop, setNumTop] = useState('5')
  const [metric, setMetric] = useState('Euclidean')
  const [querying, setQuerying] = useState(false)
  const [result, setResult] = useState(null)
  const [choice, setChoice] = useState(null)
  const [placing, setPlacing] = useState(false)
  const warmed = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const st = await api.squadds.status()
      setStatus(st)
      setValues((v) => {
        const next = { ...v }
        for (const [k, t] of Object.entries(st.targets ?? {})) {
          if (next[k] === undefined) next[k] = String(initialTargets?.[k] ?? t.default)
        }
        return next
      })
      if (st.downloaded && !warmed.current) {
        warmed.current = true
        api.squadds.warm().catch(() => {})
      }
      return st
    } catch (e) {
      setError(apiErrorText(e))
      return null
    }
  }, [initialTargets])

  useEffect(() => {
    if (!open) return undefined
    refresh()
    return undefined
  }, [open, refresh])

  // Targets handed over by the page, from a Schematic tab link, replace what is typed.
  useEffect(() => {
    if (!open || !initialTargets) return
    const typed = Object.fromEntries(Object.entries(initialTargets).map(([k, x]) => [k, String(x)]))
    setValues((v) => ({ ...v, ...typed }))
  }, [open, initialTargets])

  // While the backend downloads the database or starts its worker, keep the status fresh.
  const busyBackend = status && (status.download?.state === 'running' || status.worker?.state === 'starting')
  useEffect(() => {
    if (!open || !busyBackend) return undefined
    return visibleInterval(refresh, POLL_MS)
  }, [open, busyBackend, refresh])

  if (!open) return null

  const sys = status?.systems?.find((s) => s.id === system)
  const targets = status?.targets ?? {}
  const rows = result ? resultRows(result, false) : []
  const chosen = rows.find((r) => r.id === choice) ?? null
  const metal = doc?.tool === 'metal'
  const sizeable = metal && selected && SIZEABLE[selected.component] && chosen && canSize(selected, chosen)

  async function download() {
    setError(null)
    try {
      await api.squadds.download()
      await refresh()
    } catch (e) {
      setError(apiErrorText(e))
    }
  }

  async function cancel() {
    try {
      await api.squadds.cancelDownload()
      await refresh()
    } catch (e) {
      setError(apiErrorText(e))
    }
  }

  async function find() {
    setError(null)
    setQuerying(true)
    try {
      const asked = Object.fromEntries((sys?.targets ?? []).map((k) => [k, Number(values[k])]))
      const r = await api.squadds.query({ system, targets: asked, num_top: Number(numTop), metric, interpolate: true })
      setResult({ ...r, systemId: system })
      // The interpolated design is chosen first, else the closest simulated one.
      if (r.interpolated) setChoice(r.interpolated.id)
      else setChoice(r.rows[0]?.id ?? null)
    } catch (e) {
      setError(apiErrorText(e))
    } finally {
      setQuerying(false)
      refresh()
    }
  }

  // Puts the chosen design into the document: 'add' places new components, 'apply' sizes the selected one.
  async function place(mode) {
    if (!chosen) return
    const adding = mode === 'add'
    let base = doc
    if (adding && !metal) {
      const question =
        'SQuADDS designs are Qiskit Metal components. Start a new Qiskit Metal design with this one? The current design is cleared (save it first to keep it).'
      if (doc.instances.length && !window.confirm(question)) return
      base = { ...emptyDoc('metal', doc.name ?? '', doc.foundry), chip: doc.chip }
    }
    setError(null)
    setPlacing(true)
    try {
      const how = adding ? { mode, system: result.systemId, chip } : { mode, target: selected.id }
      const r = await api.squadds.toDesign(base, chosen.design, how)
      onDone(r.doc, r.notes ?? [], adding ? r.added : [selected.id])
    } catch (e) {
      setError(apiErrorText(e))
    } finally {
      setPlacing(false)
    }
  }

  function chooseSystem(id) {
    setSystem(id)
    setResult(null)
    setChoice(null)
  }

  const workerState = status?.worker?.state
  return (
    <div className="gdsi-backdrop" role="dialog" aria-modal="true" aria-label="Design from targets (SQuADDS)">
      <div className="gdsi-dialog sq-dialog">
        <div className="gdsi-head">
          <h2>
            <Target size={16} aria-hidden="true" /> Design from targets <span className="muted">SQuADDS</span>
          </h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="gdsi-body">
          {!status && !error && <p className="muted"><Loader2 className="spin" size={14} aria-hidden="true" /> Reading the database status…</p>}
          {status && !status.downloaded && <DatabaseState status={status} onDownload={download} onCancel={cancel} />}
          {status?.downloaded && (
            <>
              <div className="sq-row" role="radiogroup" aria-label="System">
                {status.systems.map((s) => (
                  <label key={s.id} className="lp-check" title={`Places ${s.places}`}>
                    <input type="radio" name="sq-system" checked={system === s.id} onChange={() => chooseSystem(s.id)} /> {s.label}
                  </label>
                ))}
              </div>
              <div className="sq-row sq-targets">
                {(sys?.targets ?? []).map((k) => (
                  <label key={k} className="lp-field">
                    <span>
                      {targets[k]?.label} ({targets[k]?.unit})
                    </span>
                    <input className="sim-input" type="text" inputMode="decimal" aria-label={`${targets[k]?.label} (${targets[k]?.unit})`}
                      value={values[k] ?? ''} onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
                  </label>
                ))}
                <label className="lp-field">
                  <span>Designs</span>
                  <input className="sim-input lp-short" type="text" inputMode="numeric" aria-label="Number of designs" value={numTop} onChange={(e) => setNumTop(e.target.value)} />
                </label>
                <label className="lp-field">
                  <span>Distance</span>
                  <select className="sim-input" aria-label="Distance metric" value={metric} onChange={(e) => setMetric(e.target.value)}>
                    {(status.metrics ?? []).map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                </label>
                <button type="button" className="btn btn-primary" disabled={querying} onClick={find}>
                  {querying ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <Target size={15} aria-hidden="true" />} Find designs
                </button>
              </div>
              {workerState === 'starting' && (
                <p className="muted" role="status">
                  <Loader2 className="spin" size={14} aria-hidden="true" /> Starting SQuADDS and reading the database (15-30 s the first time)…
                </p>
              )}
              {workerState === 'error' && status.worker.error && <p className="lp-error" role="alert">{status.worker.error}</p>}
            </>
          )}
          {error && (
            <p className="lp-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" /> {error}
            </p>
          )}
          {result && (
            <>
              {result.outside?.length > 0 && (
                <p className="sq-warn" role="status">
                  <AlertTriangle size={14} aria-hidden="true" /> Outside the database's range:{' '}
                  {outsideText(result, targets)}.
                  The closest designs may be far from the target.
                </p>
              )}
              {(result.notes ?? []).map((n) => <p key={n} className="sq-warn">{n}</p>)}
              <Results result={result} system={status?.systems?.find((s) => s.id === result.systemId)} targets={targets} choice={choice} onChoose={setChoice} />
              {chosen && (
                <details className="sq-options">
                  <summary>Options of the chosen design</summary>
                  <pre>{JSON.stringify(chosen.design, null, 1)}</pre>
                </details>
              )}
            </>
          )}
          {status && (
            <p className="muted sq-cite">
              Designs from the SQuADDS database ({status.repo}, <a href={status.homepage} target="_blank" rel="noreferrer">documentation</a>). {status.citation}.
            </p>
          )}
        </div>
        <div className="gdsi-foot">
          {result && !metal && <span className="muted">SQuADDS designs are Qiskit Metal components.</span>}
          {sizeable && (
            <button type="button" className="btn" disabled={placing} onClick={() => place('apply')}
              title={`Set the chosen design's sizes on ${selected.id} (${selected.component})`}>
              Apply to {selected.id}
            </button>
          )}
          <button type="button" className="btn btn-primary" disabled={!chosen || placing} onClick={() => place('add')}>
            {placing && <Loader2 className="spin" size={15} aria-hidden="true" />} {metal ? 'Add to the design' : 'Start a Qiskit Metal design with it'}
          </button>
        </div>
      </div>
    </div>
  )
}
