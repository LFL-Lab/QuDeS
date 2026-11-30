import { useState } from 'react'
import { api } from '../api/client.js'
import { useAnalysis, usePanelState } from '../hooks/useScqAnalysis.js'
import { axisLabel, bareText, chartSeries, curvesCsv, download, mapCsv, sweepAxis } from '../utils/scqAnalysis.js'
import { defaultRange, operatorChoices, parseStates } from '../utils/scqSheet.js'
import { fmt } from '../utils/results.js'
import Heatmap from './Heatmap.jsx'
import LineChart from './LineChart.jsx'
import { Check, CsvButton, DataTable, ErrorBanner, Field, ResultSection, RunButton, Select } from './ScqControls.jsx'
import SaveSimulationButton from './SaveSimulation.jsx'

/** The parameter, range and point count of one sweep axis. */
function AxisFields({ title, params, axis, onChange, aria }) {
  const set = (patch) => onChange({ ...axis, ...patch })
  return (
    <div className="hb-row">
      <Select
        label={title}
        value={axis.id}
        onChange={(id) => set({ id, ...defaultRange(params.find((p) => p.id === id)) })}
        options={[{ value: '', label: 'choose…' }, ...params.map((p) => ({ value: p.id, label: p.label }))]}
        aria={`${aria} parameter`}
      />
      <Field label="From" value={axis.start} onChange={(v) => set({ start: v })} aria={`${aria} start`} />
      <Field label="To" value={axis.stop} onChange={(v) => set({ stop: v })} aria={`${aria} stop`} />
      <Field label="Points" value={axis.points} onChange={(v) => set({ points: v })} aria={`${aria} points`} />
    </div>
  )
}

const KINDS = {
  spectrum: 'Levels against a parameter',
  transitions: 'Transitions from a state',
  map: 'Two-parameter map',
  matelem: 'Matrix elements',
  dispersion: 'Charge / flux dispersion',
}
const LABELING_OPTIONS = [
  { value: 'DE', label: 'DE' },
  { value: 'LX', label: 'LX' },
  { value: 'BE', label: 'BE' },
]
const MAP_QUANTITIES = [
  { value: 'transition', label: 'Transition Ej − Ei' },
  { value: 'level', label: 'Level Ei − E0' },
  { value: 'anharmonicity', label: 'Anharmonicity E2 − 2E1 + E0' },
]
const MAX_MATRIX_ELEMENT_LEVELS = 8 // the backend computes matrix elements against a parameter for at most this many levels
const DEFAULT_CONFIG = {
  kind: 'spectrum',
  evals: '8',
  subtract: false,
  labeling: 'DE',
  qtype: 'transition',
  qi: '0',
  qj: '1',
  operator: '',
  disp: '',
  dispI: '0',
  dispJ: '1',
  dispPoints: '40',
  initial: '',
  final: '',
  photons: '1',
  sidebands: false,
  positive: false,
  pairs: '0-1',
  ratio: false,
}
const DEFAULT_AXES = { a: { id: '', start: '', stop: '', points: '41' }, b: { id: '', start: '', stop: '', points: '21' } }

/** Whether a kind of sweep makes sense for the current target. */
function kindAvailable(kind, sub, subs) {
  if (kind === 'transitions') return !sub && subs.length > 1
  if (kind === 'matelem') return !!sub
  if (kind === 'dispersion') return !!sub?.dispersion?.length
  return true
}

/** A state typed as one level per subsystem, or null when the field is blank. */
function parseLevelList(text) {
  const levels = parseStates(text)
  return levels.length ? levels : null
}

const formatX = (v) => fmt(v, 5)

/** The chart and avoided-crossing table of levels against a parameter. */
function spectrumResult(res, x, docName) {
  const curves = res.series.map((s) => ({ id: `l${s.level}`, label: `E${s.level}${res.subtract_ground ? ' − E0' : ''}`, y: s.y }))
  const body = (
    <>
      <LineChart series={chartSeries(x, curves)} xLabel={axisLabel(res.param)} yLabel={res.subtract_ground ? 'E − E0 (GHz)' : 'Energy (GHz)'} xFormat={formatX} />
      {res.avoided?.length > 0 && (
        <DataTable
          testId="scq-avoided"
          caption="Smallest gaps between neighboring levels over the sweep (avoided crossings)"
          columns={[
            { key: 'levels', label: 'Levels', render: (r) => `${r.levels[0]} – ${r.levels[1]}` },
            { key: 'gap', label: 'Gap (GHz)', render: (r) => fmt(r.gap, 5) },
            { key: 'at', label: `At ${res.param.label}`, render: (r) => fmt(r.at, 5) },
          ]}
          rows={res.avoided.map((r) => ({ ...r, key: r.levels.join('-') }))}
        />
      )}
      {res.dispersive?.length > 0 && (
        <>
          <h4>Dispersive coefficients against the parameter (GHz)</h4>
          <LineChart series={chartSeries(x, res.dispersive.map((d, i) => ({ id: `d${i}`, label: d.name, y: d.y })))} xLabel={res.param.label} yLabel="Shift (GHz)" xFormat={formatX} />
        </>
      )}
    </>
  )
  const csv = () => download(`${docName}-sweep.csv`, curvesCsv(res.param.id, x, res.series.map((s) => ({ label: `E${s.level}`, y: s.y }))))
  return { body, csv }
}

/** The chart of the coupled system's transitions from the chosen initial state. */
function transitionsResult(res, x, docName) {
  const curves = res.transitions.map((t, i) => ({ id: `t${i}`, label: `${bareText(t.initial, res.subsystems)} → ${bareText(t.final, res.subsystems)}`, y: t.y }))
  const perPhoton = res.photon_number > 1 ? ` / ${res.photon_number}` : ''
  const body = <LineChart series={chartSeries(x, curves)} xLabel={axisLabel(res.param)} yLabel={`Transition energy${perPhoton} (GHz)`} xFormat={formatX} />
  const csv = () => download(`${docName}-transitions.csv`, curvesCsv(res.param.id, x, curves))
  return { body, csv }
}

/** The heat map of a level or transition over two parameters. */
function mapResult(res, docName) {
  const body = (
    <Heatmap
      x={res.x}
      y={res.y}
      z={res.z}
      xLabel={`${res.xparam.label} (${res.xparam.unit})`}
      yLabel={`${res.yparam.label} (${res.yparam.unit})`}
      zLabel={`${res.quantity} (GHz)`}
      title={res.quantity}
    />
  )
  const csv = () => download(`${docName}-map.csv`, mapCsv(res.x, res.y, res.z))
  return { body, csv }
}

/** The chart of the chosen matrix elements against a parameter; `pairsText` lists pairs like "0-1, 1-2". */
function matrixElementResult(res, x, docName, pairsText) {
  const wanted = pairsText.split(/[\s,;]+/).filter(Boolean).map((pair) => pair.split('-').map(Number))
  const curves = wanted
    .filter(([i, j]) => i < res.levels && j < res.levels)
    .map(([i, j]) => ({ id: `m${i}${j}`, label: `|⟨${i}|${res.operator}|${j}⟩|`, y: res.abs.map((t) => t[i][j]) }))
  const body = (
    <>
      <LineChart series={chartSeries(x, curves)} xLabel={axisLabel(res.param)} yLabel="|matrix element|" xFormat={formatX} />
      <p className="muted">Levels 0 to {res.levels - 1} are available; choose the pairs to draw in “Pairs”.</p>
    </>
  )
  const csv = () => download(`${docName}-matelem.csv`, curvesCsv(res.param.id, x, curves))
  return { body, csv }
}

/**
 * The chart of a transition's charge or flux dispersion against a parameter.
 *
 * With `againstRatio` and an EJ sweep, the x axis becomes EJ/EC, using the EC the backend reports for the subsystem.
 */
function dispersionResult(res, x, docName, againstRatio) {
  const ec = againstRatio && res.param.id.endsWith('.EJ') ? res.reference[res.param.id.replace('.EJ', '.EC')] : null
  const xs = ec ? x.map((v) => v / ec) : x
  const label = `${res.dispersion} dispersion of ${res.transition[0]}→${res.transition[1]}`
  const body = (
    <LineChart
      series={chartSeries(xs, [{ id: 'disp', label, y: res.dispersion_values }])}
      xLabel={ec ? `${res.param.label} / EC` : axisLabel(res.param)}
      yLabel={`Bandwidth over ${res.dispersion} (GHz)`}
      xFormat={formatX}
      logY
    />
  )
  const csv = () => download(`${docName}-dispersion.csv`, curvesCsv(res.param.id, x, [{ label: 'dispersion_GHz', y: res.dispersion_values }]))
  return { body, csv }
}

/** The result body and CSV writer of a sweep, or nulls when the answer does not match the chosen kind. */
function sweepResult(kind, res, cfg, docName) {
  const x = res.x
  if (kind === 'spectrum' && res.series) return spectrumResult(res, x, docName)
  if (kind === 'transitions' && res.transitions) return transitionsResult(res, x, docName)
  if (kind === 'map' && res.z) return mapResult(res, docName)
  if (kind === 'matelem' && res.abs) return matrixElementResult(res, x, docName, cfg.pairs)
  if (kind === 'dispersion' && res.dispersion_values) return dispersionResult(res, x, docName, cfg.ratio)
  return { body: null, csv: null }
}

/**
 * The Sweeps tab of the scqubits analysis.
 *
 * It offers levels against one parameter (with the avoided crossings found), a two-parameter map of a level or a
 * transition, matrix elements against a parameter, the transitions of the coupled system from a chosen initial state,
 * charge or flux dispersion, and the dispersive coefficients against a parameter.
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {object} props.info the backend's description of the sheet: its subsystems and sweepable parameters.
 * @param {string} props.target what the backend sweeps: one subsystem or the whole sheet.
 * @param {object} [props.sub] the selected subsystem, or null for the whole system.
 * @param {boolean} props.ready whether the sheet can be analyzed.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects the component an error names.
 */
export default function ScqSweep({ doc, info, target, sub, ready, onProblem, onSelectPart }) {
  const subs = info?.subsystems ?? []
  const kinds = Object.keys(KINDS).filter((k) => kindAvailable(k, sub, subs))
  const allParams = info?.parameters ?? []
  const params = sub ? allParams.filter((p) => p.owner === sub.id) : allParams
  const [cfg, setCfg] = usePanelState('sweep', DEFAULT_CONFIG)
  const [axes, setAxes] = usePanelState('sweepAxes', DEFAULT_AXES)
  const [localError, setLocalError] = useState('')
  const kind = kinds.includes(cfg.kind) ? cfg.kind : 'spectrum'
  // An axis whose parameter is not on the sheet any more counts as not chosen.
  const known = (axis) => (params.some((p) => p.id === axis.id) ? axis : { ...axis, id: '' })
  const a = known(axes.a)
  const b = known(axes.b)
  const operators = operatorChoices(subs, sub)
  const operator = operators.some((o) => o.value === cfg.operator) ? cfg.operator : (operators[0]?.value ?? '')
  const disp = sub?.dispersion?.includes(cfg.disp) ? cfg.disp : (sub?.dispersion?.[0] ?? '')

  /** The request options of the chosen sweep, or the error that stops it. */
  function build() {
    const first = sweepAxis(a.id, a)
    if (first.error) return { error: first.error }
    const options = { kind, params: [first.axis] }
    if (kind === 'spectrum') Object.assign(options, { evals: Number(cfg.evals), subtract_ground: cfg.subtract, labeling: cfg.labeling })
    if (kind === 'map') {
      const second = sweepAxis(b.id, b, 'The second axis')
      if (second.error) return { error: second.error }
      Object.assign(options, { params: [first.axis, second.axis], quantity: { type: cfg.qtype, i: Number(cfg.qi), j: Number(cfg.qj) }, labeling: cfg.labeling })
    }
    if (kind === 'matelem') Object.assign(options, { operator, evals: Math.min(Number(cfg.evals), MAX_MATRIX_ELEMENT_LEVELS) })
    if (kind === 'dispersion') Object.assign(options, { dispersion: disp, transition: [Number(cfg.dispI), Number(cfg.dispJ)], point_count: Number(cfg.dispPoints) })
    if (kind === 'transitions') {
      Object.assign(options, {
        evals: Number(cfg.evals),
        initial: parseLevelList(cfg.initial),
        final: parseLevelList(cfg.final),
        photon_number: Number(cfg.photons),
        sidebands: cfg.sidebands,
        make_positive: cfg.positive,
        labeling: cfg.labeling,
      })
    }
    return { options }
  }
  const [state, runRaw, stale] = useAnalysis(doc, (options) => api.schematic.scq.sweep(doc, target, options), { onProblem })
  function run() {
    const built = build()
    setLocalError(built.error || '')
    if (!built.error) runRaw(built.options)
  }
  const res = state?.res
  const names = subs.map((s) => s.id)
  const { body, csv } = res ? sweepResult(kind, res, cfg, doc.name) : { body: null, csv: null }
  const levelsField = (
    <Field label={kind === 'matelem' ? 'Levels (≤ 8)' : 'Levels'} value={cfg.evals} onChange={(v) => setCfg({ evals: v })} aria="Levels per point" />
  )
  const showsLevels = kind === 'spectrum' || kind === 'transitions' || kind === 'matelem'
  const showsLabeling = !sub && (kind === 'spectrum' || kind === 'map' || kind === 'transitions')

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        <div className="hb-row">
          <Select label="Sweep" value={kind} onChange={(v) => setCfg({ kind: v })} options={kinds.map((k) => ({ value: k, label: KINDS[k] }))} aria="Kind of sweep" />
          {showsLevels && levelsField}
          {kind === 'spectrum' && <Check label="relative to the ground state" checked={cfg.subtract} onChange={(v) => setCfg({ subtract: v })} />}
          {showsLabeling && (
            <Select label="Labeling" value={cfg.labeling} onChange={(v) => setCfg({ labeling: v })} options={LABELING_OPTIONS} aria="Labeling scheme" narrow />
          )}
        </div>
        <AxisFields title={kind === 'map' ? 'Parameter on x' : 'Parameter'} params={params} axis={a} onChange={(v) => setAxes({ a: v })} aria="First axis" />
        {kind === 'map' && (
          <>
            <AxisFields title="Parameter on y" params={params} axis={b} onChange={(v) => setAxes({ b: v })} aria="Second axis" />
            <div className="hb-row">
              <Select label="Quantity" value={cfg.qtype} onChange={(v) => setCfg({ qtype: v })} options={MAP_QUANTITIES} aria="Quantity to map" />
              {cfg.qtype !== 'anharmonicity' && <Field label="i" value={cfg.qi} onChange={(v) => setCfg({ qi: v })} aria="Level i" />}
              {cfg.qtype === 'transition' && <Field label="j" value={cfg.qj} onChange={(v) => setCfg({ qj: v })} aria="Level j" />}
            </div>
          </>
        )}
        {kind === 'matelem' && (
          <div className="hb-row">
            <Select label="Operator" value={operator} onChange={(v) => setCfg({ operator: v })} options={operators.map((o) => ({ value: o.value, label: o.label }))} aria="Operator" />
            <Field label="Pairs (i-j)" value={cfg.pairs} onChange={(v) => setCfg({ pairs: v })} aria="Level pairs" narrow={false} title="e.g. 0-1, 1-2" />
          </div>
        )}
        {kind === 'dispersion' && (
          <div className="hb-row">
            <Select label="Dispersion in" value={disp} onChange={(v) => setCfg({ disp: v })} options={(sub?.dispersion ?? []).map((d) => ({ value: d, label: d }))} aria="Dispersion parameter" title="The parameter scanned over 0 to 1 to find the bandwidth of the transition" />
            <Field label="Level i" value={cfg.dispI} onChange={(v) => setCfg({ dispI: v })} aria="Dispersion level i" />
            <Field label="Level j" value={cfg.dispJ} onChange={(v) => setCfg({ dispJ: v })} aria="Dispersion level j" />
            <Field label="Scan points" value={cfg.dispPoints} onChange={(v) => setCfg({ dispPoints: v })} aria="Dispersion scan points" />
            <Check label="plot against EJ/EC" checked={cfg.ratio} onChange={(v) => setCfg({ ratio: v })} />
          </div>
        )}
        {kind === 'transitions' && (
          <div className="hb-row">
            <Field label={`Initial (${names.join(', ')})`} value={cfg.initial} onChange={(v) => setCfg({ initial: v })} aria="Initial state" narrow={false} title="One level per subsystem, e.g. 0, 0. Blank: the ground state" />
            <Field label="Final (blank: all)" value={cfg.final} onChange={(v) => setCfg({ final: v })} aria="Final state" narrow={false} />
            <Field label="Photons" value={cfg.photons} onChange={(v) => setCfg({ photons: v })} aria="Photon number" />
            <Check label="sidebands" checked={cfg.sidebands} onChange={(v) => setCfg({ sidebands: v })} />
            <Check label="positive energies" checked={cfg.positive} onChange={(v) => setCfg({ positive: v })} />
          </div>
        )}
        <div className="hb-row">
          <RunButton onClick={run} running={state?.status === 'running'} disabled={!ready || !params.length}>
            Run sweep
          </RunButton>
          {res && csv && <CsvButton onClick={csv} />}
          <SaveSimulationButton kinds={['schematic.scq.sweep']} />
          <span className="muted">At most 400 points (120 along a charge or flux dispersion, 2500 on a map); a sweep stops after 2 minutes.</span>
        </div>
        {localError && (
          <div className="banner banner-error" role="alert">
            {localError}
          </div>
        )}
      </section>
      <ErrorBanner state={state} onSelectPart={onSelectPart} />
      {res && body && (
        <ResultSection label="Sweep result" stale={stale} again="Run again." testId="scq-sweep-result">
          {body}
        </ResultSection>
      )}
    </div>
  )
}
