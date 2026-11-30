import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Gauge, Loader2, RefreshCw } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import CapacitanceLom from '../components/CapacitanceLom.jsx'
import DesignViewer from '../components/DesignViewer.jsx'
import GdsSourcePanel from '../components/GdsSourcePanel.jsx'
import QcapStatus, { useQcapStatus } from '../components/QcapStatus.jsx'
import SaveSimulationButton from '../components/SaveSimulation.jsx'
import { builtFor, rememberBuild } from '../state/layoutBuildCache.js'
import useGdsSource from '../hooks/useGdsSource.js'
import designState from '../state/designState.js'
import { loadLayoutDoc } from '../state/layoutState.js'
import { bodiesDesign } from '../utils/gdsSource.js'
import { buildKey } from '../utils/layoutDoc.js'
import './ModulePanels.css'
import './QcapCapacitancePage.css'

const NOOP = () => {}
const VIEW_TOOLS = ['component', 'measure']
const SETTINGS_KEY = 'qudes.qcap.capacitance'
const DEFAULT_MARGIN_UM = 400
const DEFAULT_SETTINGS = { method: 'qcap', margin: String(DEFAULT_MARGIN_UM), source: 'design' }

/** The places the layout can come from: the Design tab's build, or the cell open in GDS 4 Fab. */
export const SOURCES = [
  { id: 'design', label: 'Design tab' },
  { id: 'gds', label: 'GDS 4 Fab' },
]

/** The QCap models the page offers, with the tooltip that describes each. */
export const MODELS = [
  { id: 'qcap', label: 'QCap', title: "SQuADDS's QCap: a coarse thin-film method of moments corrected by networks trained on the SQuADDS_PlanarCapacitance Ansys Q3D designs. One chip face only (no flip chip); trained on 350 µm silicon with zero-thickness metal and up to 7 conductors. Seconds; the first run compiles the solver (up to a few minutes)." },
  { id: 'qcap-fast', label: 'QCap-Fast', title: 'QCap with a learned prior instead of the solves: under a second, but only for the component families QCap was trained on (capacitors, Xmon, TransmonPocket). Its own card says to use QCap for anything that matters.' },
]

/** The remembered model and margin over the defaults. */
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null')
    if (s && typeof s === 'object') return { ...DEFAULT_SETTINGS, ...s }
  } catch {
    // No storage: the defaults.
  }
  return { ...DEFAULT_SETTINGS }
}

/** A capacitance (fF) with fewer decimals the larger it is. */
function fmt(v) {
  const a = Math.abs(v)
  if (a === 0) return '0'
  if (a >= 100) return v.toFixed(1)
  if (a >= 1) return v.toFixed(2)
  return v.toFixed(3)
}

/** One chip of a build, stacked or not, as a design the viewer can draw. */
function chipView(design, chip) {
  if (!design) return null
  const shapes = design.shapes.map((s, i) => ({
    ...s, id: s.id ?? `s${i}`, lines: s.lines ?? [], polygons: s.polygons ?? [],
  }))
  if ((design.chips?.length ?? 0) <= 1) {
    return { ...design, shapes, ground: design.ground ?? [], components: design.components ?? [] }
  }
  const mine = (x) => (x.chip ?? design.chips[0].name) === chip.name
  return {
    ...design,
    chips: [chip],
    bounds: chip.bounds,
    shapes: shapes.filter(mine),
    ground: (design.ground ?? []).filter(mine),
    components: (design.components ?? []).filter(mine),
  }
}

/** The pickable components of a build: every component with metal that is not a junction, with its chip and type. */
function pickableComponents(build, doc) {
  const instances = new Map((doc.instances ?? []).map((i) => [i.id, i]))
  const withMetal = (build?.shapes ?? []).filter((s) => s.component && !s.helper && !s.subtract && s.kind !== 'junction')
  const names = [...new Set(withMetal.map((s) => s.component))]
  return names.map((n) => ({
    name: n,
    chip: build.shapes.find((s) => s.component === n)?.chip ?? null,
    type: instances.get(n)?.component ?? 'route',
  }))
}

/** Whether QCap's model files are 'loading', all 'present' or some 'missing'. */
function modelsState(status) {
  if (!status) return 'loading'
  return status.models.every((m) => m.present) ? 'present' : 'missing'
}

/**
 * How the ground around the pick stands: closed around it (QCap's training layouts), with the rim of ground past the
 * pocket reported, or cut by the window.
 *
 * @param {object} props
 * @param {{enclosed: boolean, rim_um: number, note: string} | undefined} props.ground QCap's ground check.
 * @returns {JSX.Element | null}
 */
function GroundWindow({ ground }) {
  if (!ground) return null
  if (!ground.enclosed) {
    return (
      <p className="cap-hint qcap-ground warn" role="alert" aria-label="Ground window">
        The window does not close the ground around the selection. {ground.note}
      </p>
    )
  }
  return (
    <p className="cap-hint qcap-ground ok" aria-label="Ground window">
      The ground closes around the selection with {Math.round(ground.rim_um)} µm of ground to the window&apos;s edge.
      A thin ring of ground makes the estimate less reliable.
    </p>
  )
}

// The build and the picks, kept while the app is open, so going to another Modules subtab and back with the same
// design keeps them.
const KEPT = { key: null, chipName: null, picked: [], res: null }

/**
 * Modules > QCap capacitance (backend/services/qcap).
 *
 * The Maxwell capacitance matrix of components picked in the Design tab's design, from SQuADDS's QCap network: a coarse
 * thin-film method of moments corrected by networks trained on the SQuADDS_PlanarCapacitance Ansys Q3D designs. It handles one chip face only,
 * so a flip-chip pick is refused. The Design tab's document is built here, or its last build is taken as it is.
 * Components are picked by clicking them in the view or ticking them in the list. The answer comes with QCap's range
 * notes, and a warning when the window cuts through the ground pocket around the pick, because QCap was trained on
 * closed pockets and reads low there. The model files are a download (QcapStatus).
 *
 * @returns {JSX.Element}
 */
export default function QcapCapacitancePage() {
  const [doc] = useState(loadLayoutDoc)
  const docKey = useMemo(() => buildKey(doc), [doc])
  const [restored] = useState(() => (KEPT.key === docKey ? { ...KEPT } : null))
  const [build, setBuild] = useState(null)
  const [phase, setPhase] = useState('building') // 'building' | 'empty' | 'ready' | 'error'
  const [error, setError] = useState(null)
  const [chipName, setChipName] = useState(restored?.chipName ?? null)
  const [picked, setPicked] = useState(restored?.picked ?? [])
  const [viewMode, setViewMode] = useState('component')
  const [settings, setSettings] = useState(loadSettings)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState(null)
  const [res, setRes] = useState(restored?.res ?? null) // { data, key } of the last estimate
  const qcap = useQcapStatus()
  // The cell open in GDS 4 Fab, as the source instead of the Design tab: its bodies are the nets to pick.
  const fromGds = settings.source === 'gds'
  const gds = useGdsSource(fromGds)
  const [bodies, setBodies] = useState(null) // { summary } or { error } for the current gds.ref
  const [pickedGds, setPickedGds] = useState([])
  // The panel has no signal-strip box, so no width saved for the file in Meander applies: the body list and the
  // estimate both read the whole ground.
  const gdsRef = useMemo(() => (gds.ref ? { ...gds.ref, strip_um: null } : null), [gds.ref])
  const refKey = gdsRef ? JSON.stringify([gdsRef, gds.stamp]) : null
  useEffect(() => {
    // The bodies stay on screen while new roles are applied; they are cleared only when there is nothing to read.
    if (!fromGds || !gdsRef) {
      setBodies(null)
      return undefined
    }
    let live = true
    api.gdsSource
      .bodies(gdsRef)
      .then((summary) => live && setBodies({ summary }))
      .catch((e) => live && setBodies({ error: stripStatusLoose(e.message) }))
    return () => {
      live = false
    }
  }, [refKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const gdsView = useMemo(() => bodiesDesign(bodies?.summary), [bodies])
  // A pick of a body that the roles have since removed is dropped.
  useEffect(() => {
    const names = bodies?.summary?.bodies?.map((b) => b.name)
    if (names) setPickedGds((p) => p.filter((n) => names.includes(n)))
  }, [bodies])

  useEffect(() => {
    Object.assign(KEPT, { key: docKey, chipName, picked, res })
  }, [docKey, chipName, picked, res])
  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
    } catch {
      // no storage
    }
  }, [settings])

  // The Design tab's last build of this same design, when it has one, is taken as it is. Rebuild builds again.
  const rebuild = useCallback((force = false) => {
    if (!doc.instances?.length) {
      setPhase('empty')
      return undefined
    }
    const key = buildKey(doc)
    const kept = force === true ? null : builtFor(key)
    if (kept?.design) {
      setBuild(kept.design)
      setChipName((c) => c ?? kept.design.chips?.[0]?.name ?? null)
      setPhase('ready')
      return undefined
    }
    let live = true
    setPhase('building')
    setError(null)
    api.layout
      .build(doc)
      .then((r) => {
        if (!live) return
        if (!r?.design) throw new Error(r?.error || 'The build gave no geometry')
        rememberBuild(key, r)
        setBuild(r.design)
        setChipName((c) => c ?? r.design.chips?.[0]?.name ?? null)
        setPhase('ready')
      })
      .catch((e) => {
        if (!live) return
        setError(stripStatusLoose(e.message))
        setPhase('error')
      })
    return () => {
      live = false
    }
  }, [doc])
  useEffect(() => (fromGds ? undefined : rebuild()), [rebuild, fromGds])

  const chips = build?.chips ?? []
  const chip = chips.find((c) => c.name === chipName) ?? chips[0]
  const view = useMemo(() => chipView(build, chip), [build, chip])
  const comps = useMemo(() => pickableComponents(build, doc), [build, doc])
  const flip = (list, name) => (list.includes(name) ? list.filter((x) => x !== name) : [...list, name])
  const toggle = (name) => (fromGds ? setPickedGds((p) => flip(p, name)) : setPicked((p) => flip(p, name)))
  const set = (patch) => setSettings((s) => ({ ...s, ...patch }))

  const model = qcap.status?.models?.find((m) => m.key === settings.method)
  const missing = qcap.status && !model?.present
  const chosen = fromGds ? pickedGds : picked
  const key = (fromGds ? `gds:${JSON.stringify(gdsRef?.roles ?? null)}:` : '') + [...chosen].sort().join(',')
  const marginUm = Number(settings.margin)
  const marginOk = settings.margin.trim() !== '' && Number.isFinite(marginUm) && marginUm > 0
  const run = async () => {
    setRunning(true)
    setRunError(null)
    try {
      const data = await api.qcap.estimate({
        ...(fromGds ? { gds: gdsRef } : { design: build }),
        instances: chosen, method: settings.method, margin_um: marginUm,
      })
      setRes({ data, key })
    } catch (e) {
      setRunError(stripStatusLoose(e.message))
    } finally {
      setRunning(false)
    }
  }

  const sourceSwitch = (
    <div className="cap-row" role="radiogroup" aria-label="Layout source">
      {SOURCES.map((o) => (
        <label key={o.id} className="cap-choice">
          <input type="radio" name="qc-source" value={o.id} checked={settings.source === o.id} onChange={() => set({ source: o.id })} />
          {o.label}
        </label>
      ))}
    </div>
  )
  if (!fromGds && phase === 'empty') {
    return (
      <div className="qc-pad">
        {sourceSwitch}
        <p className="muted">
          The Design tab has no design yet. Make or open one on the <Link to="/design">Design</Link> page, or use the
          layout open in GDS 4 Fab.
        </p>
      </div>
    )
  }
  const ready = fromGds ? !!gdsView : phase === 'ready'
  const nets = fromGds ? (bodies?.summary?.bodies ?? []).filter((b) => !b.ground) : []
  const d = res?.data
  const old = res && res.key !== key
  const q = d?.details?.qcap
  const notes = (d?.notes ?? []).filter((n) => n !== q?.ground?.note)
  return (
    <div className="qc-page">
      <div className="qc-view">
        {!fromGds && chips.length > 1 && (
          <div className="qc-chips" role="radiogroup" aria-label="Chip shown">
            {chips.map((c) => (
              <label key={c.name}>
                <input type="radio" name="qc-chip" checked={c.name === chip?.name} onChange={() => setChipName(c.name)} /> {c.label ?? c.name}
                {c.flipped ? ' (flipped)' : ''}
              </label>
            ))}
          </div>
        )}
        {fromGds && bodies?.error && <p className="cap-error qc-pad" role="alert">{bodies.error}</p>}
        {fromGds && gdsView && (
          <DesignViewer
            design={gdsView}
            fitKey={`${gdsRef?.doc_id}:${gdsRef?.cell}`}
            visibility={designState.visibility}
            mode={viewMode}
            onModeChange={setViewMode}
            tools={VIEW_TOOLS}
            hovered={null}
            onHover={NOOP}
            onSelect={(name) => name && nets.some((b) => b.name === name) && toggle(name)}
            selectedComponents={pickedGds}
          />
        )}
        {!fromGds && phase === 'building' && <p className="muted qc-pad"><Loader2 size={14} className="spin" /> Building the Design tab&apos;s design…</p>}
        {!fromGds && phase === 'error' && <p className="cap-error qc-pad">{error}</p>}
        {!fromGds && phase === 'ready' && view && (
          <DesignViewer
            design={view}
            fitKey={chip?.name ?? 'chip'}
            visibility={designState.visibility}
            mode={viewMode}
            onModeChange={setViewMode}
            tools={VIEW_TOOLS}
            hovered={null}
            onHover={NOOP}
            onSelect={(name) => name && comps.some((c) => c.name === name) && toggle(name)}
            selectedComponents={picked}
          />
        )}
      </div>

      <div className="qc-panel">
        <div className="qc-head">
          <h2>QCap capacitance</h2>
          {!fromGds && (
            <button type="button" className="btn btn-small" onClick={() => rebuild(true)} disabled={phase === 'building'}
              title="Build the Design tab's design again (after changing it there)">
              <RefreshCw size={14} aria-hidden="true" /> Rebuild
            </button>
          )}
        </div>
        {sourceSwitch}
        {fromGds ? (
          <p className="muted">
            The capacitance matrix of the nets you pick in the layout open in GDS 4 Fab, from SQuADDS&apos;s QCap network,
            in seconds. Set the role of each layer, then click a body in the view or tick it below. One chip face; a quick
            number to change the design by, with Q3D or Palace for the final one.
          </p>
        ) : (
          <p className="muted">
            The capacitance matrix of the components you pick in the <Link to="/design">Design</Link> tab&apos;s design, from
            SQuADDS&apos;s QCap network, in seconds. One chip face; a quick number to change the design by, with Q3D or Palace
            for the final one. Click components in the view or tick them below.
          </p>
        )}
        {fromGds && <GdsSourcePanel src={gds} />}
        {fromGds && bodies?.summary?.notes?.map((n) => <p key={n} className="muted cap-hint">{n}</p>)}
        {fromGds && !!nets.length && (
          <div className="qc-list" role="group" aria-label="Bodies">
            {nets.map((b) => (
              <label key={b.name} className={pickedGds.includes(b.name) ? 'picked' : undefined}>
                <input type="checkbox" checked={pickedGds.includes(b.name)} onChange={() => toggle(b.name)} aria-label={`Pick ${b.name}`} />
                <strong>{b.name}</strong> <span className="muted">{Math.round(b.area_um2)} µm²</span>
              </label>
            ))}
          </div>
        )}
        {!fromGds && phase === 'ready' && (
          <div className="qc-list" role="group" aria-label="Components">
            {comps.map((c) => (
              <label key={c.name} className={picked.includes(c.name) ? 'picked' : undefined}>
                <input type="checkbox" checked={picked.includes(c.name)} onChange={() => toggle(c.name)} aria-label={`Pick ${c.name}`} />
                <strong>{c.name}</strong> <span className="muted">{c.type}{chips.length > 1 && c.chip ? ` · ${chips.find((x) => x.name === c.chip)?.label ?? c.chip}` : ''}</span>
              </label>
            ))}
          </div>
        )}

        <section className="cap-panel" aria-label="QCap estimate"
          data-qcap-models={modelsState(qcap.status)}>
          <h2>
            <Gauge size={15} aria-hidden="true" /> Capacitance matrix
          </h2>
          {qcap.error && <p className="cap-error" role="alert">{qcap.error}</p>}
          <QcapStatus what="models" status={qcap.status} refresh={qcap.refresh} compact />
          <div className="cap-row" role="radiogroup" aria-label="Model">
            {MODELS.map((m) => (
              <label key={m.id} className="cap-choice" title={m.title}>
                <input type="radio" name="qc-model" value={m.id} checked={settings.method === m.id} onChange={() => set({ method: m.id })} />
                {m.label}
              </label>
            ))}
          </div>
          <div className="cap-row">
            <label title="Metal this far around the selection is included (and clipped there). QCap was trained on conductors in a closed ground pocket; a thin ring of ground beyond it makes the estimate less reliable.">
              Margin (µm)
              <input className="sim-input lp-short" type="text" inputMode="decimal" aria-label="Margin (µm)" aria-invalid={!marginOk || undefined} value={settings.margin} onChange={(e) => set({ margin: e.target.value })} />
            </label>
            <button type="button" className="btn btn-small btn-primary" onClick={run}
              disabled={running || !ready || chosen.length === 0 || missing || !marginOk}
              title={!marginOk ? 'The margin must be a number above 0 (µm)' : chosen.length ? `Estimate the capacitance of ${chosen.join(', ')}` : 'Pick one or more components first'}>
              {running ? <Loader2 className="spin" size={14} aria-hidden="true" /> : <Gauge size={14} aria-hidden="true" />} Estimate
            </button>
            <SaveSimulationButton kinds={['estimate.qcap']} />
          </div>
          {chosen.length === 0 && ready && <p className="muted cap-hint">Pick one or more {fromGds ? 'bodies' : 'components'} to estimate their capacitance.</p>}
          {model?.warning && <p className="muted cap-hint">{model.warning}</p>}
          {running && <p className="muted cap-hint">The first QCap run compiles its solver (up to a few minutes).</p>}
          {runError && <p className="cap-error" role="alert">{runError}</p>}
          {d && (
            <div className={`cap-result${old ? ' stale' : ''}`}>
              <p className="cap-meta">
                {MODELS.find((m) => m.id === d.method)?.label} · {d.seconds.toFixed(1)} s
                {q?.substrate ? ` · ε_r ${q.substrate.eps_r}, ${q.substrate.thickness_um} µm substrate` : ''}
                {d.gds && ` · ${d.gds.cell} of the GDS 4 Fab layout`}
                {old && <span> · for {res.key.replace(/^gds:/, '').split(',').join(', ')}</span>}
              </p>
              <GroundWindow ground={q?.ground} />
              <div className="sim-table-scroll">
                <table className="sim-table cap-matrix" aria-label="Capacitance matrix (fF)">
                  <thead>
                    <tr>
                      <th>fF</th>
                      {d.nets.map((n) => <th key={n.name} title={n.components.join(', ')}>{n.name}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {d.matrix_fF.map((row, i) => (
                      <tr key={d.nets[i].name} className={d.nets[i].selected ? 'picked' : undefined}>
                        <th title={d.nets[i].components.join(', ')}>{d.nets[i].name}</th>
                        {row.map((v, j) => <td key={j} className={i === j ? 'diag' : undefined}>{fmt(v)}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted cap-hint">
                Maxwell matrix: the diagonal is each net&apos;s total capacitance, off the diagonal the (negative) coupling. Ground is the reference.
                {d.nets.some((n) => !n.selected) && ' Unselected nets inside the margin are included, held at 0 V.'}
              </p>
              {notes.length > 0 && (
                <ul className="cap-hint cap-warnings" aria-label="Range notes">
                  {notes.map((n) => <li key={n}>{n}</li>)}
                </ul>
              )}
              {q?.warnings?.length > 0 && (
                <ul className="cap-hint cap-warnings" aria-label="QCap warnings">
                  {q.warnings.map((w) => <li key={w}>{w}</li>)}
                </ul>
              )}
              <details>
                <summary>Assumptions</summary>
                <ul className="cap-assumptions">
                  {d.assumptions.map((a) => <li key={a}>{a}</li>)}
                </ul>
              </details>
              {!old && <CapacitanceLom data={d} />}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
