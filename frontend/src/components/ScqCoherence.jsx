import { useState } from 'react'
import { api } from '../api/client.js'
import { useAnalysis, usePanelState } from '../hooks/useScqAnalysis.js'
import { axisLabel, chartSeries, curvesCsv, download, sweepAxis, timeText } from '../utils/scqAnalysis.js'
import { baseChannel, defaultRange } from '../utils/scqSheet.js'
import { fmt } from '../utils/results.js'
import LineChart from './LineChart.jsx'
import { Check, CsvButton, DataTable, ErrorBanner, Field, ResultSection, RunButton, Select } from './ScqControls.jsx'
import SaveSimulationButton from './SaveSimulation.jsx'

/** The CSV columns of a coherence sweep: every channel, then the effective T1, Tφ and T2. */
function sweepCsvColumns(sweep) {
  return [
    ...sweep.series.map((s) => ({ label: s.channel, y: s.y })),
    { label: 't1_effective', y: sweep.t1_effective },
    { label: 'tphi_effective', y: sweep.tphi_effective },
    { label: 't2_effective', y: sweep.t2_effective },
  ]
}

/** The curves of a coherence sweep: every channel, then the effective T1 and T2. */
function sweepChartCurves(sweep) {
  return [
    ...sweep.series.map((s) => ({ id: s.channel, label: s.channel, y: s.y })),
    { id: 't1e', label: 'T1 effective', y: sweep.t1_effective },
    { id: 't2e', label: 'T2 effective', y: sweep.t2_effective },
  ]
}

/** One noise channel: a checkbox, and the channel's parameters while it is ticked. */
function ChannelRow({ name, spec, on, params, onToggle, onParam }) {
  return (
    <div className="scq-channel" data-tour={`scq-channel-${name}`}>
      <Check label={`${spec.label} (${name})`} checked={on} onChange={onToggle} />
      {on && (
        <span className="scq-channel-params">
          {spec.params.map((p) => (
            <Field key={p.key} label={p.label} unit={p.unit} value={params[p.key] ?? p.default} onChange={(v) => onParam(p.key, v)} aria={`${name} ${p.key}`} narrow />
          ))}
        </span>
      )}
    </div>
  )
}

/**
 * The Coherence tab of the scqubits analysis: T1, Tφ and T2 of one qubit or circuit from scqubits' noise channels.
 *
 * The T1 channels are dielectric loss, charge line, flux line, inductive loss, quasiparticles and Purcell decay. The
 * Tφ channels are 1/f flux, critical-current and charge noise. The tab gives the times for a pair of levels, the
 * effective T1 and T2, and the same against a swept parameter. A circuit generates its own channels from its
 * branches, and "Find channels" asks the backend which ones this circuit has.
 *
 * @param {object} props
 * @param {object} props.doc the schematic document.
 * @param {object} props.info the backend's description of the sheet.
 * @param {object} props.catalog the part catalog, whose `channels` describe every noise channel.
 * @param {string} props.target the subsystem the backend analyzes.
 * @param {object} [props.sub] the selected subsystem; coherence needs one.
 * @param {boolean} props.ready whether the sheet can be analyzed.
 * @param {(component: ?string) => void} props.onProblem receives the name of the component a problem is about, or null.
 * @param {(id: string) => void} props.onSelectPart selects the component an error names.
 */
export default function ScqCoherence({ doc, info, catalog, target, sub, ready, onProblem, onSelectPart }) {
  const [cfg, setCfg] = usePanelState('coherence', { low: '0', up: '1', total: true, on: {}, params: {} })
  const [axis, setAxis] = usePanelState('coherenceAxis', { id: '', start: '', stop: '', points: '21' })
  // The channel names the backend found, with the document and target they were found for.
  const [foundFor, setFoundFor] = useState(null)
  const [localError, setLocalError] = useState('')
  const channelSpecs = catalog?.channels ?? {}
  const foundForThisSheet = foundFor && foundFor.doc === doc && foundFor.target === target
  const found = foundForThisSheet ? foundFor.names : null
  const names = found ?? sub?.channels ?? []
  const usable = names.filter((n) => channelSpecs[baseChannel(n)])
  const chosen = usable.filter((n) => cfg.on[n])
  const params = (info?.parameters ?? []).filter((p) => p.owner === sub?.id)
  const axisParam = params.find((p) => p.id === axis.id)

  const channelsRequest = () => chosen.map((n) => ({ name: n, params: cfg.params[n] ?? {} }))
  const levels = [Number(cfg.low), Number(cfg.up)]
  const [point, runPoint, stalePoint] = useAnalysis(doc, () => api.schematic.scq.coherence(doc, target, { channels: channelsRequest(), levels, total: cfg.total }), { onProblem })
  const [curve, runCurve, staleCurve] = useAnalysis(doc, (a) => api.schematic.scq.coherence(doc, target, { channels: channelsRequest(), levels, total: cfg.total, params: [a] }), { onProblem })
  const [finding, setFinding] = useState(false)

  async function find() {
    setFinding(true)
    try {
      const answer = await api.schematic.scq.coherence(doc, target, { list: true })
      if (answer.ok) setFoundFor({ doc, target, names: answer.channels })
      else setLocalError(answer.error)
    } catch (e) {
      setLocalError(e.message)
    } finally {
      setFinding(false)
    }
  }

  function runSweep() {
    const checked = sweepAxis(axis.id, axis, 'The coherence sweep')
    setLocalError(checked.error || '')
    if (!checked.error) runCurve(checked.axis)
  }

  const res = point?.res
  const sweep = curve?.res
  const t1Off = chosen.length === 0

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        {!sub && <p className="muted">Coherence is computed for one qubit or circuit: choose it in “Analyze” (scqubits' noise model does not include the couplings).</p>}
        {sub && usable.length === 0 && <p className="muted">{sub.cls} has no noise channels in scqubits.</p>}
        {sub && usable.length > 0 && (
          <>
            <div className="hb-row">
              <Field label="Lower level" value={cfg.low} onChange={(v) => setCfg({ low: v })} aria="Lower level" />
              <Field label="Upper level" value={cfg.up} onChange={(v) => setCfg({ up: v })} aria="Upper level" />
              <Check label="count both directions" checked={cfg.total} onChange={(v) => setCfg({ total: v })} title="scqubits' total=True: the T1 rate sums upward and downward transitions" />
              {sub.kind === 'circuit' && (
                <button type="button" className="btn btn-small" onClick={find} disabled={finding || !ready}>
                  Find channels of this circuit
                </button>
              )}
            </div>
            <div className="scq-channels" role="group" aria-label="Noise channels">
              {usable.map((n) => (
                <ChannelRow
                  key={n}
                  name={n}
                  spec={channelSpecs[baseChannel(n)]}
                  on={!!cfg.on[n]}
                  params={cfg.params[n] ?? {}}
                  onToggle={(v) => setCfg({ on: { ...cfg.on, [n]: v } })}
                  onParam={(k, v) => setCfg({ params: { ...cfg.params, [n]: { ...(cfg.params[n] ?? {}), [k]: v } } })}
                />
              ))}
            </div>
            <div className="hb-row">
              <RunButton onClick={runPoint} running={point?.status === 'running'} disabled={!ready || t1Off}>
                Compute coherence
              </RunButton>
              {t1Off && <span className="muted">Tick at least one channel.</span>}
              <SaveSimulationButton kinds={['schematic.scq.coherence']} />
            </div>
            <div className="hb-row">
              <Select
                label="Sweep parameter"
                value={axis.id}
                onChange={(id) => setAxis({ id, ...defaultRange(params.find((p) => p.id === id)) })}
                options={[{ value: '', label: 'choose…' }, ...params.map((p) => ({ value: p.id, label: p.label }))]}
                aria="Coherence sweep parameter"
              />
              <Field label="From" value={axis.start} onChange={(v) => setAxis({ start: v })} aria="Coherence sweep start" />
              <Field label="To" value={axis.stop} onChange={(v) => setAxis({ stop: v })} aria="Coherence sweep stop" />
              <Field label="Points" value={axis.points} onChange={(v) => setAxis({ points: v })} aria="Coherence sweep points" />
              <RunButton small onClick={runSweep} running={curve?.status === 'running'} disabled={!ready || t1Off || !axisParam}>
                Coherence vs parameter
              </RunButton>
            </div>
            {localError && (
              <div className="banner banner-error" role="alert">
                {localError}
              </div>
            )}
          </>
        )}
      </section>
      <ErrorBanner state={point} onSelectPart={onSelectPart} />
      <ErrorBanner state={curve} onSelectPart={onSelectPart} />

      {res && (
        <ResultSection label="Coherence" stale={stalePoint} again="Compute again." testId="scq-coherence">
          <div className="hb-summary">
            <span className="status-badge" data-testid="scq-t1eff">
              T1 effective {timeText(res.t1_effective, fmt)}
            </span>
            <span className="status-badge" data-testid="scq-tphieff">
              Tφ effective {timeText(res.tphi_effective, fmt)}
            </span>
            <span className="status-badge status-ok" data-testid="scq-t2eff">
              T2 effective {timeText(res.t2_effective, fmt)}
            </span>
          </div>
          <DataTable
            testId="scq-channel-table"
            columns={[
              { key: 'channel', label: 'Channel', render: (r) => channelSpecs[baseChannel(r.channel)]?.label ?? r.channel },
              { key: 'name', label: 'Method', render: (r) => r.channel },
              { key: 'time', label: 'Time', render: (r) => timeText(r.time, fmt) },
              { key: 'ns', label: 'ns', render: (r) => fmt(r.time, 6) },
              { key: 'rate', label: 'Rate (1/ns)', render: (r) => fmt(r.rate, 5) },
            ]}
            rows={res.channels.map((r) => ({ ...r, key: r.channel }))}
          />
          <p className="muted">
            Levels {res.levels[0]} and {res.levels[1]}; T1 is the decay {res.levels[1]} → {res.levels[0]}
            {res.total ? ' (upward and downward rates summed)' : ''}; Tφ is the dephasing of that superposition. Times in ns.
          </p>
        </ResultSection>
      )}

      {sweep && (
        <ResultSection label="Coherence against a parameter" stale={staleCurve} again="Run again." testId="scq-coherence-sweep">
          <div className="hb-row">
            <h4>Coherence against {sweep.param.label}</h4>
            <CsvButton onClick={() => download(`${doc.name}-coherence.csv`, curvesCsv(sweep.param.id, sweep.x, sweepCsvColumns(sweep)))} />
          </div>
          <LineChart
            series={chartSeries(sweep.x, sweepChartCurves(sweep))}
            xLabel={axisLabel(sweep.param)}
            yLabel="Time (ns)"
            xFormat={(v) => fmt(v, 5)}
            logY
          />
        </ResultSection>
      )}
    </div>
  )
}
