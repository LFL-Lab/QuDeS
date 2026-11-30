import { useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import CapacitanceLom from '../components/CapacitanceLom.jsx'
import SimSource from '../components/SimSource.jsx'
import { ljNh } from '../utils/quantities.js'
import { wsStorage } from '../workspace/workspace.js'
import useNarrow from '../hooks/useNarrow.js'
import './ModulePanels.css'
import './QuantizePage.css'

const PATH_KEY = 'qudes.lom.modulePath'
// Capacitance units to fF.
const SCALE = { aF: 1e-3, fF: 1, pF: 1e3, nF: 1e6, uF: 1e9, mF: 1e12, F: 1e15 }
// Below this width of its own area (px), for example with the assistant drawer open, the page uses one column.
const NARROW_BELOW_PX = 1040

const isGround = (name) => /^(ground|gnd)/i.test(name)

/** A matrix entry for display: one decimal from 100 up, else four significant figures. */
function num(v) {
  if (v == null || !Number.isFinite(v)) return '–'
  if (Math.abs(v) >= 100) return v.toFixed(1)
  return v.toPrecision(4)
}

/** The simulation path opened last, or '' when none is stored. */
function remembered() {
  try {
    return wsStorage.getItem(PATH_KEY) || ''
  } catch {
    return ''
  }
}

/**
 * Modules > LOM: the lumped-oscillator model (backend services/lom.py) of a capacitance simulation.
 *
 * The source is an Ansys Q3D matrix export or a Palace electrostatic run (services/quantum/sources.py). The Maxwell
 * matrix of the signal nets is quantized together with the junctions between them and optional readout resonators
 * hung on a net. The junctions are prefilled from the build's circuit hints, which say which nets each junction
 * bridges and give its Lj. The results are dressed frequencies, anharmonicities, χ and E_J / E_C.
 *
 * Nets held at ground are left out of the circuit. Nets named like a ground start ticked, since Q3D often exports
 * the ground plane as a net of its own.
 *
 * @returns {JSX.Element}
 */
export default function LomPage() {
  const [fitRef, narrow] = useNarrow(NARROW_BELOW_PX)
  const [path, setPath] = useState(remembered)
  const [src, setSrc] = useState(null)
  const [grounded, setGrounded] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  function load(p) {
    if (!p) return
    setBusy(true)
    setError(null)
    api.modules
      .lomLoad(p)
      .then((s) => {
        setSrc(s)
        setPath(p)
        setGrounded(s.nets.filter(isGround))
        try {
          wsStorage.setItem(PATH_KEY, p)
        } catch {
          // Remembering the path is a convenience only.
        }
      })
      .catch((e) => {
        setSrc(null)
        setError(stripStatusLoose(e.message))
      })
      .finally(() => setBusy(false))
  }

  useEffect(() => {
    if (path) load(path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The source in CapacitanceLom's shape: nets, the matrix in fF, and the junctions with the nets they bridge, where a
  // grounded net reads as ground.
  const data = useMemo(() => {
    if (!src) return null
    const toFf = SCALE[src.unit] ?? 1
    const end = (net) => (!net || grounded.includes(net) ? 'ground' : net)
    return {
      nets: src.nets.map((name) => ({ name })),
      matrix_fF: src.matrix.map((row) => row.map((v) => v * toFf)),
      junctions: (src.junctions ?? []).map((j) => ({ name: j.name, nets: [end(j.a), end(j.b)], lj_nh: ljNh(j.lj) })),
    }
  }, [src, grounded])

  const toggle = (n) => setGrounded((g) => (g.includes(n) ? g.filter((x) => x !== n) : [...g, n]))

  return (
    <div ref={fitRef} className={'qz-page' + (narrow ? ' is-narrow' : '')}>
      <div className="qz-inputs">
        <h2>LOM</h2>
        <p className="muted">
          Lumped-oscillator model of a capacitance simulation (Q3D or Palace electrostatic): the Maxwell matrix with the
          junctions&apos; Lj across the nets they bridge and optional readout resonators, quantized with the full cosine -
          dressed frequencies, anharmonicities, χ / ZZ and E_J / E_C.
        </p>
        <SimSource kind="capacitance" selected={src?.path ?? path} onPick={(it) => load(it.path)}
          hint="Q3D *_capacitance.txt exports and Palace electrostatic runs in the folder and its subfolders." />
        {busy && <p className="muted"><Loader2 size={14} className="spin" /> Reading…</p>}
        {error && <p className="qz-error">{error}</p>}
        {src && (
          <>
            <h3 className="qz-sub">{src.label}</h3>
            {src.warnings?.map((w) => <p key={w} className="qz-warn">{w}</p>)}
            {/* The matrix is often wider than its column, so it scrolls sideways (also with the arrow keys once
                focused). The Ground tick and the net names stay pinned at the left, and long header names are cut
                to fit, with the whole name in the tooltip. */}
            <p className="qz-matrix-note" id="lom-matrix-note">Maxwell capacitance (fF). Ticked nets are held at ground (left out of the circuit).</p>
            <div className="sim-table-scroll qz-matrix-scroll" role="region" aria-label="Capacitance matrix, scrolls sideways" tabIndex={0}>
              <table className="sim-table qz-matrix" aria-label="Capacitance matrix" aria-describedby="lom-matrix-note">
                <thead>
                  <tr>
                    <th className="qz-pin-0">Ground</th><th className="qz-pin-1" />
                    {src.nets.map((n) => <th key={n}><span className="qz-colname" title={n}>{n}</span></th>)}
                  </tr>
                </thead>
                <tbody>
                  {src.nets.map((n, i) => (
                    <tr key={n} className={grounded.includes(n) ? 'qz-grounded' : undefined}>
                      <td className="qz-pin-0"><input type="checkbox" checked={grounded.includes(n)} onChange={() => toggle(n)} aria-label={`${n} held at ground`} /></td>
                      <th className="qz-pin-1"><span className="qz-rowname" title={n}>{n}</span></th>
                      {data.matrix_fF[i].map((v, k) => <td key={k} className={i === k ? 'diag' : undefined}>{num(v)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
      <div className="qz-results">
        {data && grounded.length < src.nets.length && (
          <CapacitanceLom key={`${src.path}|${grounded.join(',')}`} data={data} grounded={grounded}
            note={`From ${src.label}. The junctions' own capacitance is not in the matrix: add it as Cj.`} />
        )}
        {!src && !busy && <p className="muted qz-pad">Pick a capacitance simulation.</p>}
      </div>
    </div>
  )
}
