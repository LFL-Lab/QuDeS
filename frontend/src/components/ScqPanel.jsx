import { useState } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { api } from '../api/client.js'
import { stopScq, usePanelState, useScqRunning } from '../hooks/useScqAnalysis.js'
import { StopButton } from './SchematicChrome.jsx'
import ScqCoherence from './ScqCoherence.jsx'
import ScqHamiltonian from './ScqHamiltonian.jsx'
import ScqMatrix from './ScqMatrix.jsx'
import ScqSpectrum from './ScqSpectrum.jsx'
import ScqSweep from './ScqSweep.jsx'
import ScqTools from './ScqTools.jsx'
import ScqWave from './ScqWave.jsx'
import './ScqPanel.css'

const SYSTEM = '__system__' // the target value that stands for the whole coupled system
const TABS = [
  { id: 'spectrum', label: 'Spectrum' },
  { id: 'matrix', label: 'Matrix elements' },
  { id: 'wave', label: 'Wavefunctions' },
  { id: 'sweep', label: 'Sweeps' },
  { id: 'coherence', label: 'Coherence' },
  { id: 'hamiltonian', label: 'Hamiltonian' },
  { id: 'tools', label: 'Units & about' },
]

/**
 * The subsystem to analyze, or SYSTEM for the whole system.
 *
 * A sheet with a single subsystem always analyzes that one. A composite sheet keeps the user's choice while it still
 * names a subsystem of the sheet, and otherwise falls back to the whole system.
 */
function resolveTarget(chosen, subs, composite) {
  if (!composite) return subs[0]?.id ?? SYSTEM
  if (chosen === SYSTEM || subs.some((s) => s.id === chosen)) return chosen
  return SYSTEM
}

/**
 * The analysis panel of the scqubits engine, with one tab per kind of analysis.
 *
 * Every analysis runs on demand with the button of its tab and is marked stale when the sheet changes afterwards.
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {{status: string, res?: object, error?: string, component?: string}} props.info what the backend says the
 *   sheet contains (hooks/useScqInfo.js): its subsystems, their operators and the parameters that can be swept.
 * @param {object} props.catalog the catalog of schematic parts.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects a component of the sheet.
 */
export default function ScqPanel({ doc, info, catalog, onProblem, onSelectPart }) {
  const [tab, setTab] = useState('spectrum')
  const [common, setCommon] = usePanelState('common', { target: SYSTEM })
  const hasDescription = info.status === 'ok' || info.status === 'loading'
  const res = hasDescription ? (info.res ?? null) : null
  const subs = res?.subsystems ?? []
  const composite = !!res?.composite
  const target = resolveTarget(common.target, subs, composite)
  const sub = subs.find((s) => s.id === target) ?? null
  const ready = !!res
  const running = useScqRunning()
  const shared = { doc, info: res, catalog, target, sub, ready, onProblem, onSelectPart }

  return (
    <div className="scq" data-testid="scq-panel">
      <div className="scq-bar">
        <div className="sch-tabs" role="tablist" aria-label="Analysis">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={'sch-tab' + (tab === t.id ? ' active' : '')} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
        {ready && (
          <label className="scq-target">
            <span className="muted">Analyze</span>
            <select className="sim-input" value={target} onChange={(e) => setCommon({ target: e.target.value })} aria-label="Subsystem to analyze">
              {composite && <option value={SYSTEM}>Whole system ({subs.map((s) => s.id).join(' + ')})</option>}
              {subs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} ({s.cls}, {s.dim} levels)
                </option>
              ))}
            </select>
          </label>
        )}
        {running > 0 && (
          <span className="scq-stop">
            <Loader2 size={14} className="spin" /> <span className="muted">{running === 1 ? 'Running…' : `${running} running…`}</span>
            <StopButton onStop={() => stopScq(api.schematic.scq.stop)} />
          </span>
        )}
        {info.status === 'loading' && (
          <span className="muted scq-status">
            <Loader2 size={14} className="spin" /> reading the sheet…
          </span>
        )}
        {ready && (
          <span className="muted scq-status" data-testid="scq-dim">
            Hilbert space dimension {res.dim}
          </span>
        )}
      </div>

      {info.status === 'empty' && (
        <p className="muted scq-hint">
          Place a Transmon or other block from “Qubits &amp; resonators”, or build a circuit from capacitors, inductors and junctions between a Ground and its nodes; couple several with a Coupling.
        </p>
      )}
      {info.status === 'error' && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={16} /> {info.error}
          {info.component && (
            <button type="button" className="btn btn-small" onClick={() => onSelectPart(info.component)}>
              Show {info.component}
            </button>
          )}
        </div>
      )}

      {res?.warnings?.length > 0 && (
        <div className="banner banner-warn" role="status" data-testid="scq-warnings">
          <AlertTriangle size={16} />
          <ul className="sch-warnings">
            {res.warnings.map((w) => (
              <li key={w.component}>
                {w.message}{' '}
                <button type="button" className="btn btn-small" onClick={() => onSelectPart(w.component)}>
                  Show {w.component}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="scq-body">
        {tab === 'spectrum' && <ScqSpectrum {...shared} />}
        {tab === 'matrix' && <ScqMatrix {...shared} />}
        {tab === 'wave' && <ScqWave {...shared} />}
        {tab === 'sweep' && <ScqSweep {...shared} />}
        {tab === 'coherence' && <ScqCoherence {...shared} />}
        {tab === 'hamiltonian' && <ScqHamiltonian {...shared} />}
        {tab === 'tools' && <ScqTools />}
      </div>
    </div>
  )
}
