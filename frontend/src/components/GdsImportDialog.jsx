import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, FileUp, Loader2, X } from 'lucide-react'
import { api } from '../api/client.js'
import './GdsImportDialog.css'

/** The design tools a GDS file can be recreated in. */
export const TOOLS = [
  { id: 'metal', label: 'Qiskit Metal' },
  { id: 'gdswell', label: 'gdswell' },
  { id: 'gdsfactory', label: 'gdsfactory' },
]
const ROLES = [
  ['metal', 'Metal'],
  ['cut', 'Cut-out'],
  ['helper', 'Helper'],
  ['ignore', 'Ignore'],
]
const MODES = [
  ['exact', 'Exact: library components only where they reproduce the file'],
  ['approximate', 'Approximate: also accept components that are close (2 %)'],
  ['polygons', 'Polygons only: no recognition'],
]

// The default match tolerance between the file and the rebuilt design, in µm.
const DEFAULT_TOL_UM = 0.02
// How often a running conversion job is asked for its progress, in ms.
const JOB_POLL_MS = 700
// Half a chip side in µm per mm of chip size: the CPW map frames the whole chip when nothing was found.
const HALF_UM_PER_MM = 500
// Width and gap pairs listed in the CPW summary.
const COMMON_CPW_SHOWN = 3

function fileName(path) {
  return String(path || '').split(/[\\/]/).pop()
}

// A length in um rounded to two decimals, without the unit.
const roundedUm = (v) => Number(v.toFixed(2))
const um = (v) => `${Number(Number(v).toFixed(v >= 100 ? 0 : 2))} µm`

function gapText(segment) {
  return segment.gap_um == null ? '?' : um(segment.gap_um)
}

/** The box [x0, y0, x1, y1] (µm) around every segment and cut the CPW split found, or the whole chip when none. */
function extent(split, chip) {
  const xs = []
  const ys = []
  const add = ([x, y]) => {
    xs.push(x)
    ys.push(y)
  }
  for (const segment of split.segments) {
    for (const line of segment.centerline) line.forEach(add)
  }
  for (const cut of split.cuts) cut.points.forEach(add)
  if (!xs.length) {
    const halfX = (chip?.size_x || 1) * HALF_UM_PER_MM
    const halfY = (chip?.size_y || 1) * HALF_UM_PER_MM
    return [-halfX, -halfY, halfX, halfY]
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

/**
 * Where the CPW split (services/gds_import/cpw_split.py) cut traces free.
 *
 * The segments it found are thin lines along their centerlines and the cuts are red marks, in the document's frame
 * (µm, y up), framed to what was found.
 */
function CpwMap({ split, chip }) {
  const [x0, y0, x1, y1] = extent(split, chip)
  const size = Math.max(x1 - x0, y1 - y0, 1)
  const pad = size * 0.04
  const mark = size * 0.012
  // The group flips y with scale(1,-1), so the drawing's y range [y0, y1] shows as [-y1, -y0].
  return (
    <svg className="gdsi-cpw-map" data-testid="gdsi-cpw-map" viewBox={`${x0 - pad} ${-y1 - pad} ${x1 - x0 + 2 * pad} ${y1 - y0 + 2 * pad}`}
      role="img" aria-label="CPW traces and cut lines">
      <g transform="scale(1,-1)">
        {split.segments.map((s) => s.centerline.map((line, i) => (
          <polyline key={`${s.role}${s.id}.${i}`} points={line.map((p) => p.join(',')).join(' ')} className="gdsi-cpw-line">
            <title>{`${s.id}: ${um(s.width_um)} wide, gap ${gapText(s)}, ${um(s.length_um)} long`}</title>
          </polyline>
        )))}
        {split.cuts.map((c) => {
          const [x1, y1] = c.points[0]
          const [x2, y2] = c.points[c.points.length - 1]
          return (
            <g key={`${c.role}${c.id}`} className={`gdsi-cpw-cut gdsi-cpw-${c.kind}`}>
              <title>{`${c.id}: ${c.kind === 'short' ? 'short to ground' : 'pad end'} at (${x1.toFixed(1)}, ${y1.toFixed(1)}) µm`}</title>
              <circle cx={(x1 + x2) / 2} cy={(y1 + y2) / 2} r={mark} />
              <polyline points={c.points.map((p) => p.join(',')).join(' ')} />
            </g>
          )
        })}
      </g>
    </svg>
  )
}

/** What the CPW split did: how many traces it cut free, the most common width and gap, and where it cut. */
function CpwReport({ split, chip }) {
  if (!split?.enabled) return null
  const shorts = split.cuts.filter((c) => c.kind === 'short').length
  const pads = split.cuts.length - shorts
  // The total length of each (width, gap) found, longest first.
  const kinds = new Map()
  for (const s of split.segments) {
    const key = `${um(s.width_um)} / ${gapText(s)}`
    kinds.set(key, (kinds.get(key) || 0) + s.length_um)
  }
  const common = [...kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, COMMON_CPW_SHOWN)
  return (
    <div className="gdsi-cpw" data-testid="gdsi-cpw">
      <p>
        <strong>CPW traces:</strong>{' '}
        {split.traces_cut === 0
          ? 'no trace needed cutting free.'
          : `${split.traces_cut} cut free at ${split.cuts.length} line${split.cuts.length === 1 ? '' : 's'} (${shorts} at a short to ground, ${pads} at a pad).`}{' '}
        {common.length > 0 && `Most common width / gap: ${common.map(([k, len]) => `${k} (${(len / 1000).toFixed(2)} mm)`).join(', ')}.`}
      </p>
      {split.cuts.length > 0 && (
        <details>
          <summary>Where the traces were cut</summary>
          <CpwMap split={split} chip={chip} />
          <table className="gdsi-table" aria-label="Cut lines">
            <thead>
              <tr><th>Cut</th><th>Kind</th><th>At (µm)</th><th>Width</th><th>Trace</th><th>From</th></tr>
            </thead>
            <tbody>
              {split.cuts.map((c) => {
                const n = c.points.length
                const x = (c.points[0][0] + c.points[n - 1][0]) / 2
                const y = (c.points[0][1] + c.points[n - 1][1]) / 2
                return (
                  <tr key={`${c.role}${c.id}`}>
                    <td>{c.id}</td>
                    <td>{c.kind === 'short' ? 'short' : 'pad end'}</td>
                    <td>{`${x.toFixed(1)}, ${y.toFixed(1)}`}</td>
                    <td>{um(c.width_um)}</td>
                    <td>{(c.trace_instances || []).join(', ')}</td>
                    <td>{(c.other_instances || []).join(', ')}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <p className="muted">
            Each cut only divides the metal; the pieces on either side are separate polygon components, so a cut is undone by
            merging them again, or by importing with "Separate CPW traces" off.
          </p>
        </details>
      )}
    </div>
  )
}

/** The parameters a library component was given, as "name=value" pairs. */
function paramsText(instance) {
  if (instance.kind !== 'library') return ''
  return Object.entries(instance.params || {}).map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(', ') || 'defaults'
}

/** How well a library component reproduces the file. */
function fitText(instance) {
  if (instance.kind !== 'library') return ''
  if (instance.exact) return 'exact'
  return `${(instance.ratio * 100).toFixed(2)} % off`
}

/** The check of the rebuilt design against the file, the components it is made of and the area of each layer role. */
function Report({ result }) {
  const v = result.validation
  const lib = result.instances.filter((i) => i.kind === 'library')
  const custom = result.instances.filter((i) => i.kind === 'custom')
  return (
    <div className="gdsi-report" data-testid="gdsi-report">
      <p className={v.equivalent ? 'gdsi-ok' : 'gdsi-warn'} role="status">
        {v.equivalent ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}{' '}
        {v.equivalent
          ? `Matches the file to within ${v.tolerance_um} µm (largest difference ${v.max_dev_um} µm).`
          : `Differs from the file by up to ${v.max_dev_um} µm (tolerance ${v.tolerance_um} µm); see the table.`}
      </p>
      <p>
        {result.instances.length} component{result.instances.length === 1 ? '' : 's'}: {lib.length} from the library,{' '}
        {custom.length} kept as polygons. {result.seconds} s.
      </p>
      <CpwReport split={result.cpw_split} chip={result.doc?.chip} />
      <table className="gdsi-table">
        <thead>
          <tr><th>Component</th><th>Made of</th><th>Parameters</th><th>Fit</th></tr>
        </thead>
        <tbody>
          {result.instances.map((i) => (
            <tr key={i.id}>
              <td>{i.id}</td>
              <td>{i.kind === 'library' ? i.component : `polygons (${i.polygons})`}</td>
              <td className="gdsi-params">
                {paramsText(i)}
              </td>
              <td>{fitText(i)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="gdsi-table">
        <thead>
          <tr><th>Layer role</th><th>File (µm²)</th><th>Rebuilt (µm²)</th><th>Largest diff (µm)</th></tr>
        </thead>
        <tbody>
          {v.roles.map((r) => (
            <tr key={r.role} className={r.ok ? '' : 'gdsi-bad'}>
              <td>{r.role}</td><td>{r.source_um2}</td><td>{r.built_um2}</td><td>{r.max_dev_um}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Recreates a GDS file in a design tool (Qiskit Metal, gdswell or gdsfactory).
 *
 * The person picks the file and says what each layer is. The conversion runs as a background job on the backend, and
 * the dialog shows its check against the file before the result goes to the page. The Design tab uses it to open the
 * layout document; the Simulate tab passes `save`, so the backend also writes the script, which the page loads.
 *
 * @param {object} props
 * @param {boolean} props.open shows the dialog.
 * @param {() => void} props.onClose closes it.
 * @param {(result: object) => void} props.onDone gets the conversion result (its `doc`, `instances`, `validation`).
 * @param {string} [props.tool] the tool picked at first: 'metal', 'gdswell' or 'gdsfactory'.
 * @param {boolean} [props.save] ask the backend to write the script too.
 * @param {string} [props.doneLabel] the label of the button that hands the result over.
 * @param {string} [props.title] the dialog title.
 * @returns {JSX.Element|null} nothing while closed.
 */
export default function GdsImportDialog({ open, onClose, onDone, tool: initialTool = 'metal', save = false, doneLabel = 'Use this design', title = 'Import a GDS file' }) {
  const [path, setPath] = useState(null)
  const [info, setInfo] = useState(null)
  const [roles, setRoles] = useState({})
  const [tool, setTool] = useState(initialTool)
  const [mode, setMode] = useState('exact')
  const [tol, setTol] = useState(DEFAULT_TOL_UM)
  const [cpwSplit, setCpwSplit] = useState(true)
  // null, 'picking', 'analyzing' or 'converting'.
  const [busy, setBusy] = useState(null)
  const [progress, setProgress] = useState(null)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const jobRef = useRef(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  useEffect(() => setTool(initialTool), [initialTool])
  // Quick changes of the roles send several analyses, and only the answer to the latest one is shown.
  const roleSeq = useRef(0)
  if (!open) return null

  // A new file: its layers, with the role the backend guesses for each.
  async function analyze(filePath) {
    setBusy('analyzing')
    setError(null)
    try {
      const analysis = await api.gdsImport.analyze(filePath, null)
      setInfo(analysis)
      setRoles(Object.fromEntries(analysis.layers.map((l) => [l.key, l.role])))
    } catch (e) {
      setInfo(null)
      setError(e.message)
    }
    setBusy(null)
  }

  async function choose() {
    setBusy('picking')
    setError(null)
    try {
      const { path: chosen } = await api.gdsfab.pickOpen(path ? path.replace(/[\\/][^\\/]*$/, '') : null)
      if (chosen) {
        setPath(chosen)
        setResult(null)
        await analyze(chosen)
      } else {
        setBusy(null)
      }
    } catch (e) {
      setError(e.message)
      setBusy(null)
    }
  }

  async function changeRole(key, role) {
    const next = { ...roles, [key]: role }
    setRoles(next)
    setResult(null)
    roleSeq.current += 1
    const mine = roleSeq.current
    try {
      const analysis = await api.gdsImport.analyze(path, next)
      if (mine === roleSeq.current) setInfo(analysis)
    } catch (e) {
      if (mine === roleSeq.current) setError(e.message)
    }
  }

  async function convert() {
    setBusy('converting')
    setError(null)
    setResult(null)
    setProgress({ text: 'Starting', fraction: 0 })
    try {
      const { job } = await api.gdsImport.convert({ path, tool, layers: roles, mode, tol_um: Number(tol) || DEFAULT_TOL_UM, save, cpw_split: cpwSplit })
      jobRef.current = job
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS))
        if (!aliveRef.current) return
        const status = await api.gdsImport.job(job)
        setProgress(status.progress)
        if (status.status === 'running') continue
        if (status.status === 'done') setResult(status.result)
        else if (status.status === 'cancelled') setError('Canceled.')
        else setError(status.error)
        break
      }
    } catch (e) {
      setError(e.message)
    }
    jobRef.current = null
    if (aliveRef.current) setBusy(null)
  }

  async function cancel() {
    if (jobRef.current) await api.gdsImport.cancel(jobRef.current).catch(() => {})
  }

  const converting = busy === 'converting'
  const percent = Math.round((progress?.fraction ?? 0) * 100)
  return (
    <div className="gdsi-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <div className="gdsi-dialog">
        <header className="gdsi-head">
          <h2>{title}</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose} disabled={converting}>
            <X size={18} />
          </button>
        </header>
        <div className="gdsi-body">
          <div className="gdsi-row">
            <button type="button" className="btn" onClick={choose} disabled={busy !== null}>
              {busy === 'picking' || busy === 'analyzing' ? <Loader2 size={16} className="spin" /> : <FileUp size={16} />} Choose GDS file…
            </button>
            <span className="gdsi-file">{path ? fileName(path) : 'No file chosen'}</span>
          </div>
          {info && (
            <>
              <p className="muted">
                Top cell {info.top} · {info.instances} instance{info.instances === 1 ? '' : 's'} ·{' '}
                {roundedUm(info.bbox[2] - info.bbox[0])} × {roundedUm(info.bbox[3] - info.bbox[1])} µm
                {info.grid_note ? ` · ${info.grid_note}` : ''}
              </p>
              <table className="gdsi-table" aria-label="Layers">
                <thead>
                  <tr><th>Layer</th><th>Polygons</th><th>Area (µm²)</th><th>Role</th></tr>
                </thead>
                <tbody>
                  {info.layers.map((l) => (
                    <tr key={l.key}>
                      <td>{l.key}</td>
                      <td>{l.polygons}</td>
                      <td>{l.area_um2}</td>
                      <td>
                        <select aria-label={`Role of layer ${l.key}`} value={roles[l.key] ?? l.role} disabled={busy !== null} onChange={(e) => changeRole(l.key, e.target.value)}>
                          {ROLES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="gdsi-row">
                <label>
                  Recreate in{' '}
                  <select data-tour="gds-import-tool" value={tool} onChange={(e) => setTool(e.target.value)} disabled={busy !== null}>
                    {TOOLS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                  </select>
                </label>
                <label>
                  Recognition{' '}
                  <select data-tour="gds-import-mode" value={mode} onChange={(e) => setMode(e.target.value)} disabled={busy !== null}>
                    {MODES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                  </select>
                </label>
                <label>
                  Tolerance (µm){' '}
                  <input data-tour="gds-import-tolerance" type="number" min="0.001" step="0.005" value={tol} onChange={(e) => setTol(e.target.value)} disabled={busy !== null} style={{ width: 80 }} />
                </label>
                <label title="Cut each CPW trace free from the ground where its gaps end (a short), and from a pad where its gaps widen into the pocket. Only cuts: the geometry is not changed.">
                  <input data-tour="gds-import-cpw" type="checkbox" checked={cpwSplit} onChange={(e) => setCpwSplit(e.target.checked)} disabled={busy !== null} />{' '}
                  Separate CPW traces
                </label>
              </div>
            </>
          )}
          {converting && (
            <div className="gdsi-progress" role="progressbar" aria-valuenow={percent}>
              <Loader2 size={15} className="spin" /> {progress?.text}
              <div className="gdsi-bar"><div style={{ width: `${percent}%` }} /></div>
            </div>
          )}
          {error && <p className="gdsi-warn" role="alert"><AlertTriangle size={16} /> {error}</p>}
          {result && <Report result={result} />}
        </div>
        <footer className="gdsi-foot">
          {converting ? (
            <button type="button" className="btn" onClick={cancel}>Cancel</button>
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>Close</button>
              <button type="button" className="btn" onClick={convert} disabled={!info || busy !== null}>
                {result ? 'Convert again' : 'Recreate design'}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => onDone(result)} disabled={!result}>
                {doneLabel}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
