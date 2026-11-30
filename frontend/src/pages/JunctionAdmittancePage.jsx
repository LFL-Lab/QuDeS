import { useEffect, useMemo, useState } from 'react'
import { FolderOpen, Loader2, Play } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import LineChart from '../components/LineChart.jsx'
import SimSource from '../components/SimSource.jsx'
import { cjFf, ljNh } from '../utils/quantities.js'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import useNarrow from '../hooks/useNarrow.js'
import './JunctionAdmittancePage.css'

const STORE = 'qudes.junctionAdmittance.v1'
const ROLES = [
  { id: 'junction', label: 'Junction' },
  { id: 'load', label: 'Load' },
  { id: 'open', label: 'Open' },
  { id: 'short', label: 'Short' },
]
const PALETTE = ['var(--color-accent)', '#e07a2f', '#2f9e6e', '#8b5cf6', '#d64545', '#3a8fd6']
// Below this width of its own area (px), for example with the assistant drawer open, the page uses one column.
const NARROW_BELOW_PX = 760
// Fock cutoffs used when the typed ones do not read as numbers.
const FALLBACK_FOCK_NONLINEAR = 15
const FALLBACK_FOCK_LINEAR = 5

/** A number to `d` significant figures, in exponent form outside 1e-3 to 1e6. */
function num(v, d = 4) {
  if (v == null || !Number.isFinite(v)) return '–'
  if (Math.abs(v) >= 1e-3 && Math.abs(v) < 1e6) return Number(v.toPrecision(d)).toString()
  return v.toExponential(d - 1)
}

/** A typed value as a number, or null when it is blank. */
function optionalNumber(value) {
  return value === '' || value == null ? null : Number(value)
}

/** The tooltip of a port's name: its complex reference impedance. */
function impedanceTitle(z0) {
  const [resistance, reactance] = z0
  let imaginary = ''
  if (reactance) imaginary = ` ${reactance > 0 ? '+' : '-'} ${num(Math.abs(reactance))}j`
  return `Reference impedance ${num(resistance)}${imaginary} Ω`
}

/** A mode's row label: its number, the qubit's junction or 'mode', and its frequency. */
function modeLabel(mode, index) {
  let name = 'mode'
  if (mode.kind === 'qubit') name = mode.junction?.split(' ')[0] ?? 'qubit'
  return `${index + 1}: ${name} ${num(mode.f_ghz, 5)} GHz`
}

function readStore() {
  try {
    return JSON.parse(localStorage.getItem(STORE) || 'null') ?? {}
  } catch {
    return {}
  }
}

function writeStore(v) {
  try {
    localStorage.setItem(STORE, JSON.stringify(v))
  } catch {
    // A private window or blocked storage: the inputs are just not remembered.
  }
}

function Num({ value, onChange, label, placeholder, width = 64 }) {
  return (
    <input type="number" step="any" className="ja-num" style={{ width }} value={value ?? ''} placeholder={placeholder}
      aria-label={label} onChange={(e) => onChange(e.target.value)} />
  )
}

// The values a role starts with. A port switched to the role keeps any it already has.
const ROLE_DEFAULTS = { junction: { lj_nh: '10', cj_ff: '' }, load: { z_re: '50', z_im: '' }, open: {}, short: {} }

/**
 * A port's role row, guessed the first time the file is opened.
 *
 * A Palace junction port is a junction with its own Lj and Cj. A port whose name has "jj", "junction" or
 * "josephson" in it is a junction too, and any other port is a load.
 */
function defaultRole(port) {
  if (port.kind === 'junction') {
    const cj = cjFf(port.cj)
    return { role: 'junction', lj_nh: String(ljNh(port.lj) ?? 10), cj_ff: cj ? String(cj) : '' }
  }
  const role = /jj|junction|josephson/i.test(port.name) ? 'junction' : 'load'
  return { role, ...ROLE_DEFAULTS[role] }
}

/**
 * The file's ports, named and typed by the run that wrote it (for Palace, its results.json) when that is known and
 * lists the same number of ports.
 */
function named(info, given) {
  if (given?.length !== info.nports) return info
  return { ...info, ports: info.ports.map((p, k) => ({ ...p, ...given[k], name: given[k].name || p.name })) }
}

/**
 * Modules > Black-box quantization (backend services/admittance).
 *
 * It black-box quantizes a driven simulation's Touchstone file that has the junctions as ports. The file is picked
 * from a results folder or opened directly. It can be an HFSS driven modal or terminal export, or a Palace driven run
 * with "Junctions as ports", whose port names and junction values come with it.
 *
 * Each port gets a role: a junction (with Lj and Cj put back across it), a load (50 ohm, for the feedline or a drive
 * line), open or short. The analysis gives every mode in the range with its linewidth κ (Purcell decay for a qubit,
 * readout κ for a resonator), the dressed frequencies, anharmonicities and cross-Kerr shifts (χ to the resonators, ZZ
 * between qubits), and each junction's Purcell T1 against frequency.
 *
 * @returns {JSX.Element}
 */
export default function JunctionAdmittancePage() {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const saved = useMemo(readStore, [])
  const [path, setPath] = useState(saved.path ?? '')
  const [info, setInfo] = useState(null)
  // Per file path: one role row per port.
  const [roles, setRoles] = useState(saved.roles ?? {})
  // Per file path: { f_min, f_max } in GHz.
  const [range, setRange] = useState(saved.range ?? {})
  const [fock, setFock] = useState(saved.fock ?? { nonlinear: '15', linear: '5' })
  // Per file path: the ports as the run that wrote it describes them.
  const [given, setGiven] = useState(saved.given ?? {})
  const [result, setResult] = useState(null)
  // 'loading' | 'analyzing' | null
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => writeStore({ path, roles, range, fock, given }), [path, roles, range, fock, given])

  function load(p, ports = given[p]) {
    if (!p) return
    setBusy('loading')
    setError(null)
    setResult(null)
    api.modules
      .touchstone(p)
      .then((raw) => {
        const file = named(raw, ports)
        if (ports) setGiven((g) => ({ ...g, [file.path]: ports }))
        setInfo(file)
        setPath(file.path)
        setRoles((r) => (r[file.path]?.length === file.nports ? r : { ...r, [file.path]: file.ports.map(defaultRole) }))
      })
      .catch((e) => {
        setInfo(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(null))
  }

  // Read the file of the last visit again.
  useEffect(() => {
    if (saved.path) load(saved.path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function browse() {
    const folder = path ? path.replace(/[\\/][^\\/]*$/, '') : null
    api.modules
      .pickTouchstone(folder)
      .then((picked) => {
        if (picked?.path) load(picked.path)
      })
      .catch((e) => setError(stripStatusLoose(e.message)))
  }

  const rows = (info && roles[info.path]) || []
  const setRow = (k, patch) => setRoles((r) => ({ ...r, [info.path]: rows.map((row, i) => (i === k ? { ...row, ...patch } : row)) }))
  const rng = (info && range[info.path]) || {}
  const setRng = (k) => (x) => setRange((r) => ({ ...r, [info.path]: { ...rng, [k]: x } }))

  function analyze() {
    setBusy('analyzing')
    setError(null)
    api.modules
      .analyzeAdmittance({
        path: info.path,
        ports: rows.map((r) => ({ ...r })),
        f_min_ghz: optionalNumber(rng.f_min),
        f_max_ghz: optionalNumber(rng.f_max),
        fock: { nonlinear: Number(fock.nonlinear) || FALLBACK_FOCK_NONLINEAR, linear: Number(fock.linear) || FALLBACK_FOCK_LINEAR },
      })
      .then(setResult)
      .catch((e) => {
        setResult(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(null))
  }

  const modes = result?.modes ?? []
  const curves = useMemo(
    () =>
      (result?.curves ?? [])
        .filter((c) => c.t1_us)
        .map((c, i) => ({ id: c.junction, label: `T1 of ${c.junction} (C_Σ ${num(c.c_sigma_ff, 4)} fF)`, color: PALETTE[i % PALETTE.length], x: c.freq_ghz, y: c.t1_us })),
    [result],
  )
  const juncNames = result?.junctions?.map((j) => j.name.split(' ')[0]) ?? []

  return (
    <div ref={fitRef} className={'ja-page' + (narrow ? ' is-narrow' : '')}>
      <div className="ja-inputs">
        <h2>Black-box quantization</h2>
        <p className="muted">
          A driven simulation&apos;s Touchstone file with the junctions as ports (lumped ports across the junction
          sheets), black-box quantized: the modes and their linewidths κ (Purcell decay, readout κ), the dressed
          frequencies, anharmonicities, χ and ZZ, and each junction&apos;s Purcell T1 against frequency - from one
          driven sweep, no eigenmode solve.
        </p>
        <SimSource kind="driven" selected={info?.path ?? path} onPick={(it) => load(it.path, it.ports ?? undefined)}
          hint="Touchstone files (HFSS driven modal / terminal with the junctions as ports) and Palace driven runs (Junctions as ports on) in the folder and its subfolders." />
        <div className="ja-file">
          <input type="text" className="ja-path" value={path} placeholder="Touchstone file (.sNp)" aria-label="Touchstone file"
            onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && load(path)} />
          <button type="button" className="btn btn-small" onClick={() => load(path)} disabled={!path || !!busy}>Load</button>
          <button type="button" className="btn btn-small" onClick={browse} disabled={!!busy}><FolderOpen size={14} /> Browse…</button>
        </div>
        {busy === 'loading' && <p className="muted"><Loader2 size={14} className="spin" /> Reading the file…</p>}

        {info && (
          <>
            <p className="muted ja-note">
              {info.name}: {info.nports} port{info.nports === 1 ? '' : 's'}, {info.points} points, {num(info.f_start_ghz, 5)}–{num(info.f_stop_ghz, 5)} GHz.
              The sweep must cover the modes; a fine one resolves the linewidths of the low-Q ones (the high-Q ones are
              found between the points).
            </p>
            <div className="sim-table-scroll">
              <table className="sim-table ja-ports">
                <thead>
                  <tr><th>Port</th><th>Role</th><th>Values</th></tr>
                </thead>
                <tbody>
                  {info.ports.map((p, k) => {
                    const r = rows[k] ?? {}
                    return (
                      <tr key={p.index}>
                        <td title={impedanceTitle(p.z0)}>{p.name}</td>
                        <td>
                          <select value={r.role ?? 'load'} aria-label={`Role of ${p.name}`} onChange={(e) => setRow(k, { ...ROLE_DEFAULTS[e.target.value], ...r, role: e.target.value })}>
                            {ROLES.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                          </select>
                        </td>
                        <td className="ja-values">
                          {r.role === 'junction' && (
                            <>
                              <label>Lj (nH) <Num value={r.lj_nh} onChange={(x) => setRow(k, { lj_nh: x })} label={`Lj of ${p.name} (nH)`} /></label>
                              <label title="Junction capacitance not already in the geometry">Cj (fF) <Num value={r.cj_ff} onChange={(x) => setRow(k, { cj_ff: x })} label={`Cj of ${p.name} (fF)`} placeholder="0" /></label>
                            </>
                          )}
                          {r.role === 'load' && (
                            <label>Z (Ω) <Num value={r.z_re} onChange={(x) => setRow(k, { z_re: x })} label={`Load resistance of ${p.name}`} placeholder="50" />
                              {' + j'}<Num value={r.z_im} onChange={(x) => setRow(k, { z_im: x })} label={`Load reactance of ${p.name}`} placeholder="0" width={52} /></label>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="ja-row">
              <label>Range (GHz) <Num value={rng.f_min} onChange={setRng('f_min')} label="From (GHz)" placeholder={num(info.f_start_ghz, 4)} />
                {' – '}<Num value={rng.f_max} onChange={setRng('f_max')} label="To (GHz)" placeholder={num(info.f_stop_ghz, 4)} /></label>
              <label title="Fock states kept for a mode with a junction in it, and for the others">
                Fock <Num value={fock.nonlinear} onChange={(x) => setFock({ ...fock, nonlinear: x })} label="Fock cutoff, nonlinear modes" width={44} />
                {' / '}<Num value={fock.linear} onChange={(x) => setFock({ ...fock, linear: x })} label="Fock cutoff, linear modes" width={44} />
              </label>
            </div>
            <div className="ja-row">
              <button type="button" className="btn btn-primary" onClick={analyze} disabled={!!busy || !rows.some((r) => r.role === 'junction')}>
                {busy === 'analyzing' ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Analyze
              </button>
              <SaveSimulationButton kinds={['post.blackbox']} />
            </div>
          </>
        )}
        {error && <p className="ja-error">{error}</p>}
      </div>

      <div className="ja-results">
        {result && (
          <>
            {result.warnings?.map((w) => <p key={w} className="ja-warn">{w}</p>)}
            <div className="sim-table-scroll">
              <table className="sim-table ja-table" aria-label="Modes">
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th title="Linear (the junctions as inductors)">f (GHz)</th>
                    <th title="0→1 transition with the full cosine">f dressed (GHz)</th>
                    <th title="Anharmonicity: full cosine (first order in the tooltip)">α (MHz)</th>
                    <th title="Energy decay rate κ/2π: Purcell decay of a qubit, linewidth of a resonator">κ/2π (MHz)</th>
                    <th>Q</th>
                    <th title="1 / κ">T1 (µs)</th>
                    {juncNames.map((n) => <th key={n} title={`Share of the mode's inductive energy in ${n}`}>p {n}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {modes.map((m, i) => (
                    <tr key={i} className={m.kind === 'qubit' ? 'ja-qubit' : undefined}>
                      <th>{modeLabel(m, i)}</th>
                      <td>{num(m.f_ghz, 7)}</td>
                      <td>{num(m.f_dressed_ghz, 7)}</td>
                      <td title={`first order ${num(m.alpha1_mhz)}`}>{num(m.alpha_mhz)}</td>
                      <td>{num(m.kappa_mhz)}</td>
                      <td>{num(m.q)}</td>
                      <td>{num(m.t1_us)}</td>
                      {m.participation.map((p, j) => <td key={j}>{num(p, 3)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {result.chi_mhz && modes.length > 1 && (
              <div className="sim-table-scroll">
                <table className="sim-table ja-table" aria-label="Cross-Kerr">
                  <caption>
                    Cross-Kerr χ (MHz): the shift of one mode&apos;s frequency per photon in the other - qubit-resonator
                    dispersive shift, qubit-qubit ZZ. The diagonal is the anharmonicity. First order in each tooltip.
                  </caption>
                  <thead>
                    <tr><th />{modes.map((m, i) => <th key={i}>{i + 1}</th>)}</tr>
                  </thead>
                  <tbody>
                    {modes.map((m, i) => (
                      <tr key={i}>
                        <th>{modeLabel(m, i)}</th>
                        {modes.map((_, j) => <td key={j} title={`first order ${num(result.chi1_mhz?.[i]?.[j])}`}>{num(result.chi_mhz[i][j])}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {curves.length > 0 && (
              <div className="ja-chart">
                <h3>Purcell T1 against frequency</h3>
                <p className="muted ja-note">T1 = C_Σ / Re Y_env(f): the T1 each qubit would have if tuned to f (its C_Σ held); the lines mark the modes.</p>
                <LineChart series={curves} xLabel="Frequency (GHz)" yLabel="T1 (µs)" logY tools exportName="purcell_t1"
                  vlines={modes.map((m, i) => ({ x: m.f_ghz, label: String(i + 1) }))} />
              </div>
            )}
          </>
        )}
        {!result && !busy && info && <p className="muted ja-pad">Set the ports&apos; roles and Analyze.</p>}
      </div>
    </div>
  )
}
