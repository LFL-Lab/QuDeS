import { useEffect, useState } from 'react'
import { Atom, Loader2, Plus, Trash2 } from 'lucide-react'
import { api } from '../api/client.js'
import SaveSimulationButton from './SaveSimulation.jsx'

const GROUND = 'ground'
const KINDS = [
  { id: 'quarter', label: 'λ/4' },
  { id: 'half', label: 'λ/2' },
  { id: 'lumped', label: 'Lumped' },
]

// A new junction or resonator starts with these values (Lj in nH, f in GHz, Z0 in ohm).
const NEW_JUNCTION_LJ_NH = '10'
const NEW_RESONATOR_FREQ_GHZ = '7'
const NEW_RESONATOR_Z0_OHM = '50'

// A stable default for `grounded`, so the prop does not change identity on every render.
const NONE = []

/** The junction rows of an estimate: the junctions it found between its nets, with Lj from their components. */
const junctionRows = (estimate) =>
  (estimate?.junctions ?? []).map((junction) => ({
    name: junction.name,
    a: junction.nets[0],
    b: junction.nets[1] ?? GROUND,
    lj: junction.lj_nh != null ? String(junction.lj_nh) : '',
    cj: '',
  }))

/** A number with `digits` decimals, or a dash when there is none. */
const num = (value, digits) => (value == null || Number.isNaN(value) ? '–' : value.toFixed(digits))

/** Replaces the fields in `patch` on row `index` of a list. */
function patchRow(rows, index, patch) {
  return rows.map((row, k) => (k === index ? { ...row, ...patch } : row))
}

function removeRow(rows, index) {
  return rows.filter((_, k) => k !== index)
}

/**
 * The lumped-oscillator model (backend services/lom.py) of a capacitance estimate.
 *
 * It takes the estimate's Maxwell matrix, the junctions found between its nets (Lj from their components, editable)
 * and optional readout resonators hung on a net. Quantizing the circuit gives the dressed mode frequencies,
 * anharmonicities, cross-Kerr and dispersive shifts, and E_J and E_C of each junction. The LOM module (LomPage.jsx)
 * gives it a simulation's matrix instead, with some nets held at ground and its own note.
 *
 * @param {object} props
 * @param {object} props.data the estimate: `nets` ([{ name }]), `matrix_fF` and `junctions`.
 * @param {string[]} [props.grounded] nets held at ground, left out of the junction and resonator choices.
 * @param {string} [props.note] the note under the results, in place of the one about the estimate's accuracy.
 */
export default function CapacitanceLom({ data, grounded = NONE, note }) {
  const [junctions, setJunctions] = useState(() => junctionRows(data))
  const [resonators, setResonators] = useState([])
  const [running, setRunning] = useState(false)
  const [out, setOut] = useState(null)
  const [error, setError] = useState(null)

  // A new estimate brings its own junctions, and the answer for the old matrix no longer applies.
  useEffect(() => {
    setJunctions(junctionRows(data))
    setResonators((rows) => rows.filter((resonator) => data.nets.some((net) => net.name === resonator.net)))
    setOut(null)
    setError(null)
  }, [data])

  const allNets = data.nets.map((net) => net.name)
  const nets = allNets.filter((name) => !grounded.includes(name))
  const netOptions = [...nets, GROUND]
  const editJ = (index, patch) => setJunctions((rows) => patchRow(rows, index, patch))
  const editR = (index, patch) => setResonators((rows) => patchRow(rows, index, patch))

  const addJunction = () => setJunctions((rows) => [
    ...rows,
    { name: `J${rows.length + 1}`, a: nets[0], b: nets[1] ?? GROUND, lj: NEW_JUNCTION_LJ_NH, cj: '' },
  ])
  const addResonator = () => setResonators((rows) => [
    ...rows,
    { name: `R${rows.length + 1}`, net: nets[0], freq: NEW_RESONATOR_FREQ_GHZ, z0: NEW_RESONATOR_Z0_OHM, kind: 'quarter' },
  ])

  const analyze = async () => {
    setRunning(true)
    setError(null)
    try {
      const result = await api.lom.analyze({
        nets: allNets,
        matrix: data.matrix_fF,
        unit: 'fF',
        grounded,
        junctions: junctions.map((j) => ({ name: j.name, a: j.a, b: j.b, lj: Number(j.lj), cj: Number(j.cj) || 0 })),
        resonators: resonators.map((r) => ({ name: r.name, net: r.net, freq_ghz: Number(r.freq), z0: Number(r.z0), kind: r.kind })),
      })
      setOut(result)
    } catch (e) {
      setError(e.message)
    } finally {
      setRunning(false)
    }
  }

  const junctionsReady = junctions.length > 0 && junctions.every((j) => Number(j.lj) > 0 && j.a !== j.b)
  const resonatorsReady = resonators.every((r) => Number(r.freq) > 0 && Number(r.z0) > 0)
  const ready = junctionsReady && resonatorsReady
  return (
    <div className="cap-lom" aria-label="Lumped-oscillator model">
      <h3>
        <Atom size={14} aria-hidden="true" /> Qubit parameters (LOM)
      </h3>
      {junctions.length === 0 && (
        <p className="muted cap-hint">No junction found between the nets: add one to quantize the circuit.</p>
      )}
      {junctions.length > 0 && (
        <div className="sim-table-scroll">
          <table className="sim-table cap-lom-table" aria-label="Junctions">
            <thead>
              <tr><th>Junction</th><th>Between</th><th>and</th><th>Lj (nH)</th><th>Cj (fF)</th><th /></tr>
            </thead>
            <tbody>
              {junctions.map((j, i) => (
                <tr key={i}>
                  <td><input className="sim-input" aria-label={`Junction ${i + 1} name`} value={j.name} onChange={(e) => editJ(i, { name: e.target.value })} /></td>
                  <td>
                    <select className="sim-input" aria-label={`Junction ${i + 1} net a`} value={j.a} onChange={(e) => editJ(i, { a: e.target.value })}>
                      {netOptions.map((n) => <option key={n}>{n}</option>)}
                    </select>
                  </td>
                  <td>
                    <select className="sim-input" aria-label={`Junction ${i + 1} net b`} value={j.b} onChange={(e) => editJ(i, { b: e.target.value })}>
                      {netOptions.map((n) => <option key={n}>{n}</option>)}
                    </select>
                  </td>
                  <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`Junction ${i + 1} Lj (nH)`} value={j.lj} onChange={(e) => editJ(i, { lj: e.target.value })} /></td>
                  <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`Junction ${i + 1} Cj (fF)`} placeholder="0" value={j.cj} onChange={(e) => editJ(i, { cj: e.target.value })} /></td>
                  <td>
                    <button type="button" className="btn btn-small" aria-label={`Remove junction ${i + 1}`} onClick={() => setJunctions((rows) => removeRow(rows, i))}>
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {resonators.length > 0 && (
        <div className="sim-table-scroll">
          <table className="sim-table cap-lom-table" aria-label="Resonators">
            <thead>
              <tr><th>Resonator</th><th>On net</th><th>f (GHz)</th><th>Z0 (Ω)</th><th>Kind</th><th /></tr>
            </thead>
            <tbody>
              {resonators.map((r, i) => (
                <tr key={i}>
                  <td><input className="sim-input" aria-label={`Resonator ${i + 1} name`} value={r.name} onChange={(e) => editR(i, { name: e.target.value })} /></td>
                  <td>
                    <select className="sim-input" aria-label={`Resonator ${i + 1} net`} value={r.net} onChange={(e) => editR(i, { net: e.target.value })}>
                      {nets.map((n) => <option key={n}>{n}</option>)}
                    </select>
                  </td>
                  <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`Resonator ${i + 1} f (GHz)`} value={r.freq} onChange={(e) => editR(i, { freq: e.target.value })} /></td>
                  <td><input className="sim-input lp-short" inputMode="decimal" aria-label={`Resonator ${i + 1} Z0 (Ω)`} value={r.z0} onChange={(e) => editR(i, { z0: e.target.value })} /></td>
                  <td>
                    <select className="sim-input" aria-label={`Resonator ${i + 1} kind`} value={r.kind} onChange={(e) => editR(i, { kind: e.target.value })}>
                      {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                    </select>
                  </td>
                  <td>
                    <button type="button" className="btn btn-small" aria-label={`Remove resonator ${i + 1}`} onClick={() => setResonators((rows) => removeRow(rows, i))}>
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="cap-row">
        <button type="button" className="btn btn-small" onClick={addJunction}>
          <Plus size={13} aria-hidden="true" /> Junction
        </button>
        <button type="button" className="btn btn-small" title="A readout resonator on a net (its bare frequency and impedance; the coupling comes from the matrix)"
          onClick={addResonator}>
          <Plus size={13} aria-hidden="true" /> Resonator
        </button>
        <button type="button" className="btn btn-small btn-primary" onClick={analyze} disabled={running || !ready}
          title={!junctionsReady ? 'Every junction needs an Lj above 0 between two different nets'
            : !resonatorsReady ? 'Every resonator needs f and Z0 above 0'
              : 'Quantize the circuit: dressed frequencies, anharmonicities and dispersive shifts'}>
          {running ? <Loader2 className="spin" size={14} aria-hidden="true" /> : <Atom size={14} aria-hidden="true" />} Analyze
        </button>
        <SaveSimulationButton kinds={['post.lom']} />
      </div>
      {error && <p className="cap-error" role="alert">{error}</p>}
      {out && (
        <>
          <div className="sim-table-scroll">
            <table className="sim-table cap-matrix" aria-label="Modes">
              <thead>
                <tr><th>Mode</th><th>Kind</th><th>f (GHz)</th><th>α (MHz)</th>{out.modes.map((m) => <th key={m.mode}>χ with {m.mode} (MHz)</th>)}</tr>
              </thead>
              <tbody>
                {out.modes.map((m, i) => (
                  <tr key={m.mode}>
                    <th>{m.mode} · {m.label}</th>
                    <td>{m.kind}</td>
                    <td className="diag">{num(m.f_ghz, 4)}</td>
                    <td>{num(m.alpha_mhz, 1)}</td>
                    {/* The diagonal of χ is the anharmonicity, shown in its own column. */}
                    {out.chi_mhz[i].map((chi, k) => <td key={k}>{k === i ? '' : num(chi, 3)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="sim-table-scroll">
            <table className="sim-table cap-matrix" aria-label="Junction energies">
              <thead>
                <tr><th>Junction</th><th>E_J (GHz)</th><th>E_C (MHz)</th><th>E_J/E_C</th><th>C_Σ (fF)</th></tr>
              </thead>
              <tbody>
                {out.junctions.map((j) => (
                  <tr key={j.name}>
                    <th>{j.name}</th>
                    <td>{num(j.ej_ghz, 2)}</td>
                    <td>{num(j.ec_ghz * 1e3, 1)}</td>
                    <td>{num(j.ej_over_ec, 1)}</td>
                    <td>{num(j.c_sigma_ff, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {out.warnings?.length > 0 && <p className="muted cap-hint">{out.warnings.join(' ')}</p>}
          <p className="muted cap-hint">
            {note ?? "From this estimate's matrix: a capacitance a few % off moves f roughly half as much. Confirm with Q3D or Palace."}
          </p>
        </>
      )}
    </div>
  )
}
