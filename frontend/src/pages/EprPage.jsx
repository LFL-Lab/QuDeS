import { useEffect, useRef, useState } from 'react'
import { Loader2, Play, Square } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import usePlatformCaps from '../hooks/usePlatformCaps.js'
import SimSource from '../components/SimSource.jsx'
import { wsStorage } from '../workspace/workspace.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import useNarrow from '../hooks/useNarrow.js'
import { statusLabel } from '../utils/statusLabel.js'
import './QuantizePage.css'

// workspace storage key of the last simulation opened here.
const PATH_KEY = 'qudes.epr.modulePath'
// Interval (ms) between polls of a running AEDT participation read.
const POLL_MS = 1500
// Fock-space cutoffs used when a typed cutoff is not a number: modes with a junction, and linear modes.
const DEFAULT_FOCK_NONLINEAR = 15
const DEFAULT_FOCK_LINEAR = 5
// Lines of a running job's log shown under it.
const LOG_TAIL_LINES = 60

/**
 * Formats a number to `d` significant digits, switching to exponential notation outside [1e-3, 1e6).
 * A missing or non-finite value prints as a dash.
 */
const num = (v, d = 4) => {
  if (v == null || !Number.isFinite(v)) return '–'
  if (v === 0) return '0'
  const magnitude = Math.abs(v)
  if (magnitude >= 1e-3 && magnitude < 1e6) return Number(v.toPrecision(d)).toString()
  return v.toExponential(d - 1)
}

/** The simulation path last opened on this page, or '' when none is stored. */
function remembered() {
  try {
    return wsStorage.getItem(PATH_KEY) || ''
  } catch {
    return ''
  }
}

/** Row label of a mode: its index, its junction (for a qubit mode) and its frequency (GHz). */
function modeLabel(mode) {
  const what = mode.kind === 'qubit' ? mode.junction : 'mode'
  return `${mode.mode}: ${what} ${num(mode.f_ghz, 5)} GHz`
}

/**
 * Modules > EPR: energy-participation quantization of an eigenmode solve (backend services/quantum/epr.py).
 *
 * A Palace eigenmode run carries each junction's signed participation p_mj itself. For an HFSS eigenmode solve, a
 * background job reads the participations from the solved AEDT project with pyEPR (quantum/epr_aedt.py) and saves
 * them as <design>_<setup>_epr.json beside the project, so they are read only once. The picked modes go into the
 * full-cosine Hamiltonian, which gives dressed frequencies, anharmonicities, χ / ZZ, and from each mode's Q its κ
 * and T1.
 *
 * @returns {JSX.Element}
 */
export default function EprPage() {
  // One column when the page's own area is narrow, for example with the assistant drawer open.
  const [fitRef, narrow] = useNarrow(1040)
  const [path, setPath] = useState(remembered)
  const [src, setSrc] = useState(null)
  // An opened AEDT project: {path, setups: [{design, setup, saved}], locked}.
  const [aedt, setAedt] = useState(null)
  const [job, setJob] = useState(null)
  const [include, setInclude] = useState([])
  const [renorm, setRenorm] = useState(true)
  const [fock, setFock] = useState({ nonlinear: '15', linear: '5' })
  const [result, setResult] = useState(null)
  // 'loading' or 'analyzing' while a request runs.
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const poll = useRef(null)

  function load(sourcePath) {
    if (!sourcePath) return
    setBusy('loading')
    setError(null)
    setResult(null)
    api.modules
      .eprLoad(sourcePath)
      .then((source) => {
        setSrc(source)
        setAedt(null)
        setPath(sourcePath)
        setInclude(source.modes.map((_, i) => i))
        try {
          wsStorage.setItem(PATH_KEY, sourcePath)
        } catch {
          // Storage unavailable: remembering the path is only a convenience.
        }
      })
      .catch((e) => {
        setSrc(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(null))
  }

  function openProject(projectPath) {
    setBusy('loading')
    setError(null)
    setResult(null)
    api.modules
      .eprAedtSetups(projectPath)
      .then((project) => {
        setAedt(project)
        setSrc(null)
        setPath(projectPath)
      })
      .catch((e) => setError(stripStatusLoose(e.message)))
      .finally(() => setBusy(null))
  }

  const pick = (item) => {
    if (item.kind === 'aedt') openProject(item.path)
    else load(item.path)
  }

  // Follows a participation read: its log while it runs, then the file it wrote.
  function follow(current) {
    setJob(current)
    clearTimeout(poll.current)
    if (current?.status !== 'running') return
    poll.current = setTimeout(() => {
      api.modules
        .eprAedtJob(0)
        .then((latest) => {
          follow(latest)
          if (latest?.status === 'succeeded' && latest.result?.file) {
            load(latest.result.file)
          } else if (latest && latest.status !== 'running' && latest.result && !latest.result.ok) {
            setError(latest.result.error)
          }
        })
        .catch(() => follow(current))
    }, POLL_MS)
  }

  useEffect(() => {
    if (path) {
      if (/\.aedt$/i.test(path)) openProject(path)
      else load(path)
    }
    api.modules.eprAedtJob(0).then((running) => running?.status === 'running' && follow(running)).catch(() => {})
    return () => clearTimeout(poll.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function read(setup) {
    setError(null)
    api.modules
      .eprAedtRun({ path: aedt.path, design: setup.design, setup: setup.setup })
      .then(follow)
      .catch((e) => setError(stripStatusLoose(e.message)))
  }

  function analyze() {
    setBusy('analyzing')
    setError(null)
    const cutoffs = {
      nonlinear: Number(fock.nonlinear) || DEFAULT_FOCK_NONLINEAR,
      linear: Number(fock.linear) || DEFAULT_FOCK_LINEAR,
    }
    api.modules
      .eprAnalyze({ path: src.path, modes: include, renorm, fock: cutoffs })
      .then(setResult)
      .catch((e) => {
        setResult(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(null))
  }

  const running = job?.status === 'running'
  const platform = usePlatformCaps()
  // Reading from an .aedt needs AEDT, which macOS does not have.
  const aedtOff = !platform.aedt_supported
  const toggle = (index) => setInclude((picked) => {
    if (picked.includes(index)) return picked.filter((x) => x !== index)
    return [...picked, index].sort((a, b) => a - b)
  })
  const junctions = src?.junctions ?? []
  const modes = result?.modes ?? []

  return (
    <div ref={fitRef} className={'qz-page' + (narrow ? ' is-narrow' : '')}>
      <div className="qz-inputs">
        <h2>EPR</h2>
        <p className="muted">
          Energy-participation quantization of an eigenmode solve: each junction&apos;s share p of every mode&apos;s
          inductive energy and its sign give the zero-point phases, and the modes go into the full-cosine Hamiltonian -
          dressed frequencies, anharmonicities, χ / ZZ, and κ and T1 from each mode&apos;s Q.
        </p>
        <SimSource kind="eigenmode" selected={aedt?.path ?? src?.path ?? path} onPick={pick}
          hint="Palace eigenmode runs, participations already read from HFSS (*_epr.json), and AEDT projects to read them from." />
        {busy === 'loading' && <p className="muted"><Loader2 size={14} className="spin" /> Reading…</p>}

        {aedt && (
          <>
            <h3 className="qz-sub">{aedt.path.split(/[\\/]/).pop()}</h3>
            {aedt.locked && <p className="qz-warn">The project is open in AEDT (.lock): close it there before reading.</p>}
            {aedtOff && <p className="qz-warn" data-testid="aedt-unsupported">{platform.aedt_note} Participations already read open here.</p>}
            {aedt.setups.length === 0 && <p className="muted">No HFSS eigenmode design in this project.</p>}
            {aedt.setups.length > 0 && (
              <div className="sim-table-scroll">
                <table className="sim-table" aria-label="Eigenmode setups">
                  <caption className="qz-note">
                    pyEPR integrates the solved fields of each mode in a non-graphical AEDT (a few minutes); the result is
                    saved beside the project and opens without AEDT afterwards.
                  </caption>
                  <thead><tr><th>Design</th><th>Setup</th><th /></tr></thead>
                  <tbody>
                    {aedt.setups.map((s) => (
                      <tr key={`${s.design}/${s.setup}`}>
                        <td>{s.design}</td>
                        <td>{s.setup}</td>
                        <td>
                          {s.saved && <button type="button" className="btn btn-small" onClick={() => load(s.saved)}>Open</button>}{' '}
                          <button type="button" className="btn btn-small" onClick={() => read(s)}
                            disabled={aedtOff || running || aedt.locked} title={aedtOff ? platform.aedt_note : undefined}>
                            {s.saved ? 'Read again' : 'Read participations'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        {job && (job.status === 'running' || job.log?.length > 0) && (
          <>
            <div className="qz-row">
              {running ? <><Loader2 size={14} className="spin" /> Reading the participations in AEDT…</> : <span>AEDT job: {statusLabel(job.status)}</span>}
              {running && (
                <button type="button" className="btn btn-small" onClick={() => api.sim.cancel(job.id).then(follow).catch(() => {})}>
                  <Square size={12} /> Cancel
                </button>
              )}
            </div>
            <pre className="qz-log">{(job.log ?? []).slice(-LOG_TAIL_LINES).join('\n')}</pre>
          </>
        )}

        {src && (
          <>
            <h3 className="qz-sub">{src.label}</h3>
            {src.warnings?.map((w) => <p key={w} className="qz-warn">{w}</p>)}
            <div className="sim-table-scroll">
              <table className="sim-table qz-table" aria-label="Solved modes">
                <caption>Tick the modes to quantize (at most 6 go into the Hamiltonian: the ones the junctions hold most of).</caption>
                <thead>
                  <tr>
                    <th />
                    <th>Mode</th><th>f (GHz)</th><th>Q</th>
                    {junctions.map((j) => <th key={j.name} title={`Lj ${num(j.lj_h * 1e9)} nH`}>p {j.name}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {src.modes.map((m, i) => (
                    <tr key={i}>
                      <td><input type="checkbox" checked={include.includes(i)} onChange={() => toggle(i)} aria-label={`Use mode ${i + 1}`} /></td>
                      <th>{i + 1}</th>
                      <td>{num(m.f_ghz, 7)}</td>
                      <td>{num(m.q)}</td>
                      {junctions.map((j, k) => <td key={j.name}>{(src.s?.[i]?.[k] ?? 1) < 0 ? '−' : ''}{num(src.p[i][k], 3)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="qz-row">
              {src.energy && (
                <label title="pyEPR's renormalization: each mode's large p scaled so that the junctions hold the inductive energy the field is missing, (U_E − U_H) / U_E">
                  <input type="checkbox" checked={renorm} onChange={(e) => setRenorm(e.target.checked)} /> Renormalize p
                </label>
              )}
              <label title="Fock states kept for a mode with a junction in it, and for the others">
                Fock <input type="number" className="qz-num" value={fock.nonlinear} aria-label="Fock cutoff, nonlinear modes" onChange={(e) => setFock({ ...fock, nonlinear: e.target.value })} />
                {' / '}<input type="number" className="qz-num" value={fock.linear} aria-label="Fock cutoff, linear modes" onChange={(e) => setFock({ ...fock, linear: e.target.value })} />
              </label>
              <button type="button" className="btn btn-primary" onClick={analyze} disabled={!!busy || include.length === 0 || junctions.length === 0}>
                {busy === 'analyzing' ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Analyze
              </button>
              <SaveSimulationButton kinds={['post.epr', 'post.epr-aedt']} />
            </div>
          </>
        )}
        {error && <p className="qz-error">{error}</p>}
      </div>

      <div className="qz-results">
        {result && (
          <>
            {result.warnings?.map((w) => <p key={w} className="qz-warn">{w}</p>)}
            <div className="sim-table-scroll">
              <table className="sim-table qz-table" aria-label="Modes">
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th title="The eigenmode frequency (the junctions as linear inductors)">f (GHz)</th>
                    <th title="0→1 transition with the full cosine">f dressed (GHz)</th>
                    <th title="Anharmonicity: full cosine (first order in the tooltip)">α (MHz)</th>
                    <th title="Energy decay rate κ/2π = f / Q">κ/2π (MHz)</th>
                    <th>Q</th>
                    <th title="1 / κ">T1 (µs)</th>
                    {result.junctions.map((j) => <th key={j.name} title={`Share of the mode's inductive energy in ${j.name}`}>p {j.name}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {modes.map((m) => (
                    <tr key={m.mode} className={m.kind === 'qubit' ? 'qz-qubit' : undefined}>
                      <th>{modeLabel(m)}</th>
                      <td>{num(m.f_ghz, 7)}</td>
                      <td>{num(m.f_dressed_ghz, 7)}</td>
                      <td title={`first order ${num(m.alpha1_mhz)}`}>{num(m.alpha_mhz)}</td>
                      <td>{num(m.kappa_mhz)}</td>
                      <td>{num(m.q)}</td>
                      <td>{num(m.t1_us)}</td>
                      {m.participation.map((p, j) => <td key={j} title={m.renorm ? `renormalized ×${num(m.renorm, 3)}` : undefined}>{m.sign[j] < 0 ? '−' : ''}{num(p, 3)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {modes.length > 1 && (
              <div className="sim-table-scroll">
                <table className="sim-table qz-table" aria-label="Cross-Kerr">
                  <caption>
                    Cross-Kerr χ (MHz): one mode&apos;s shift per photon in the other - qubit-resonator dispersive shift,
                    qubit-qubit ZZ. The diagonal is the anharmonicity. First order in each tooltip.
                  </caption>
                  <thead>
                    <tr><th />{modes.map((m) => <th key={m.mode}>{m.mode}</th>)}</tr>
                  </thead>
                  <tbody>
                    {modes.map((m, i) => (
                      <tr key={m.mode}>
                        <th>{modeLabel(m)}</th>
                        {modes.map((_, k) => <td key={k} title={`first order ${num(result.chi1_mhz?.[i]?.[k])}`}>{num(result.chi_mhz?.[i]?.[k])}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="sim-table-scroll">
              <table className="sim-table qz-table" aria-label="Junctions">
                <thead><tr><th>Junction</th><th>Lj (nH)</th><th>E_J (GHz)</th></tr></thead>
                <tbody>
                  {result.junctions.map((j) => (
                    <tr key={j.name}><th>{j.name}</th><td>{num(j.lj_nh)}</td><td>{num(j.ej_ghz)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted qz-note">
              Hilbert space {result.hilbert_dim ?? '–'} states. κ and T1 are from the solve&apos;s Q: whatever loss it had
              (ports, lossy dielectrics, an absorbing wall) - a lossless solve gives none.
            </p>
          </>
        )}
        {!result && !busy && src && <p className="muted qz-pad">Pick the modes and Analyze.</p>}
        {!src && !aedt && !busy && <p className="muted qz-pad">Pick an eigenmode simulation.</p>}
      </div>
    </div>
  )
}
