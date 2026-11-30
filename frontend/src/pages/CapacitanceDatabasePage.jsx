import { useEffect, useMemo, useState } from 'react'
import { Database, Gauge, Loader2, Search } from 'lucide-react'
import { api } from '../api/client.js'
import QcapStatus, { useQcapStatus } from '../components/QcapStatus.jsx'
import './ModulePanels.css'
import './CapacitanceDatabasePage.css'

// Fill colors of the signal conductors, cycled when a design has more nets than colors.
const COLORS = ['#AB3329', '#E0A800', '#381A61', '#3B7DD8', '#E78429', '#7C4B73', '#2A9D8F', '#ED968C']
// Designs per page of the design list.
const PAGE = 50
const METHODS = [
  { id: 'qcap', label: 'QCap' },
  { id: 'qcap-fast', label: 'QCap-Fast' },
]
// Margin around the layout drawing, as a fraction of the larger chip side.
const LAYOUT_PADDING_FRACTION = 0.03
// Couplings smaller than this (fF) show no inline percentage: their relative error is meaningless.
const SMALL_ENTRY_FF = 0.05

/** Formats a capacitance (fF) with fewer decimals the larger it is; a missing value prints as a dash. */
const fmt = (v) => {
  if (v === null || v === undefined) return '–'
  const magnitude = Math.abs(v)
  if (magnitude >= 100) return v.toFixed(1)
  if (magnitude >= 1) return v.toFixed(2)
  return v.toFixed(3)
}

/** Percent difference of `got` from `ref`, or null when there is no reference. */
const pct = (got, ref) => (ref ? (got / ref - 1) * 100 : null)

/** Display label of a method id, or the id itself for an unknown method. */
function methodLabel(methodId) {
  return METHODS.find((method) => method.id === methodId)?.label ?? methodId
}

/** CSS class that colors a matrix entry by its percent difference from Q3D. */
function differenceClass(differencePct) {
  if (differencePct === null) return ''
  const magnitude = Math.abs(differencePct)
  if (magnitude < 1) return 'cdb-good'
  if (magnitude < 3) return 'cdb-fair'
  return 'cdb-off'
}

/** "first-last of total" for a page of the design list (1-based, inclusive). */
function pageRange(designPage) {
  const last = Math.min(designPage.offset + PAGE, designPage.total)
  return `${designPage.offset + 1}-${last} of ${designPage.total}`
}

/** Formats a signed number with an explicit plus sign for non-negative values. */
function signed(value, digits) {
  const sign = value >= 0 ? '+' : ''
  return `${sign}${value.toFixed(digits)}`
}

/**
 * SVG path data for a polygon with holes.
 *
 * The y axis is negated because layout coordinates point up and SVG coordinates point down.
 */
function path(rings) {
  return rings.map((ring) => `M${ring.map(([x, y]) => `${x},${-y}`).join('L')}Z`).join('')
}

/** Draws a design's ground plane in gray and each signal conductor in its own color. */
function LayoutView({ layout }) {
  if (!layout) return null
  const [x0, y0, x1, y1] = layout.bounds
  const pad = LAYOUT_PADDING_FRACTION * Math.max(x1 - x0, y1 - y0)
  return (
    <svg className="cdb-layout" viewBox={`${x0 - pad} ${-y1 - pad} ${x1 - x0 + 2 * pad} ${y1 - y0 + 2 * pad}`} role="img"
      aria-label="Design layout: ground gray, conductors colored">
      {layout.ground.map((polygon, i) => (
        <path key={`g${i}`} d={path([polygon.outer, ...polygon.holes])} fillRule="evenodd" className="cdb-ground" />
      ))}
      {layout.conductors.map((conductor, k) => conductor.polygons.map((polygon, i) => (
        <path key={`${conductor.name}-${i}`} d={path([polygon.outer, ...polygon.holes])} fillRule="evenodd"
          fill={COLORS[k % COLORS.length]}>
          <title>{conductor.name}</title>
        </path>
      )))}
    </svg>
  )
}

/**
 * Capacitance matrix table; with a reference, each entry is colored and annotated by its difference from it.
 */
function Matrix({ label, nets, matrix, reference = null }) {
  return (
    <div className="sim-table-scroll">
      <table className="sim-table cap-matrix" aria-label={label}>
        <thead>
          <tr>
            <th>fF</th>
            {nets.map((n) => <th key={n}>{n}</th>)}
          </tr>
        </thead>
        <tbody>
          {matrix.map((row, i) => (
            <tr key={nets[i]}>
              <th>{nets[i]}</th>
              {row.map((value, j) => {
                const differencePct = reference ? pct(value, reference[i][j]) : null
                const diagonalClass = i === j ? 'diag ' : ''
                let title
                if (differencePct !== null) {
                  const differenceFf = (value - reference[i][j]).toFixed(3)
                  title = `${signed(differencePct, 2)} % from Q3D (${differenceFf} fF)`
                }
                const showInlinePct = differencePct !== null && Math.abs(reference[i][j]) >= SMALL_ENTRY_FF
                return (
                  <td key={j} className={`${diagonalClass}${differenceClass(differencePct)}`} title={title}>
                    {fmt(value)}
                    {showInlinePct && <small> {differencePct >= 0 ? '+' : ''}{differencePct.toFixed(1)}%</small>}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Table of difference statistics: each method against Q3D, and QCap-Fast against QCap when both ran.
 *
 * @param {object} props
 * @param {object} props.results Per-method results keyed by method id.
 * @param {object} [props.vs] Cross-method statistics.
 * @param {number} props.floor Smallest coupling (fF) included in the coupling statistics.
 */
function Summary({ results, vs, floor }) {
  const comparisons = Object.entries(results)
    .filter(([, result]) => result.vs_q3d)
    .map(([methodId, result]) => [`${methodLabel(methodId)} vs Q3D`, result.vs_q3d])
  if (vs?.qcap_fast_vs_qcap) comparisons.push(['QCap-Fast vs QCap', vs.qcap_fast_vs_qcap])
  if (!comparisons.length) return null
  return (
    <div className="sim-table-scroll">
    <table className="sim-table cdb-summary" aria-label="Differences">
      <thead>
        <tr>
          <th />
          <th title="Largest |difference| of a net's total capacitance">Diagonal, max</th>
          <th>Diagonal, median</th>
          <th title={`Couplings of at least ${floor} fF`}>Coupling, max</th>
          <th>Mean |Δ|</th>
          <th>Max |Δ|</th>
        </tr>
      </thead>
      <tbody>
        {comparisons.map(([name, stats]) => (
          <tr key={name}>
            <th>{name}</th>
            <td>{stats.diag_max_pct ?? '–'} %</td>
            <td>{stats.diag_median_pct ?? '–'} %</td>
            <td>{stats.coupling_max_pct === null ? '–' : `${stats.coupling_max_pct} %`}</td>
            <td>{stats.mae_fF} fF</td>
            <td>{stats.max_abs_fF} fF</td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  )
}

/**
 * Modules > Capacitance database: browse the Q3D dataset QCap was trained on and compare solvers against it.
 *
 * The dataset is SQuADDS_PlanarCapacitance, the Ansys Q3D capacitance matrices of planar layouts
 * (backend/services/qcap). The page lists the component families and their designs, shows a design's layout and Q3D
 * matrix, and solves it with QCap and QCap-Fast beside Q3D, with nothing fitted. QCap was trained on every labeled
 * design, so its match here is in-sample.
 *
 * @returns {JSX.Element}
 */
export default function CapacitanceDatabasePage() {
  const qcap = useQcapStatus()
  const present = qcap.status?.dataset?.present
  const [familyIndex, setFamilyIndex] = useState(null)
  const [filters, setFilters] = useState({ family: '', split: 'val', n_conductors: '', search: '' })
  const [page, setPage] = useState({ offset: 0, data: null })
  const [picked, setPicked] = useState(null)
  const [detail, setDetail] = useState(null)
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const [methods, setMethods] = useState(['qcap'])
  const [comparison, setComparison] = useState(null)

  useEffect(() => {
    if (!present) return
    api.qcap.families().then(setFamilyIndex).catch((e) => setError(e.message))
  }, [present])

  useEffect(() => {
    if (!present) return
    let live = true
    api.qcap.designs({ ...filters, offset: page.offset, limit: PAGE })
      .then((data) => live && setPage((previous) => ({ ...previous, data })))
      .catch((e) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [present, filters, page.offset])

  const open = async (designId) => {
    setPicked(designId)
    setDetail(null)
    setComparison(null)
    setError(null)
    setBusy('design')
    try {
      setDetail(await api.qcap.design(designId))
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(null)
    }
  }
  const run = async () => {
    setBusy('compare')
    setError(null)
    try {
      setComparison(await api.qcap.compare({ design_id: picked, methods }))
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(null)
    }
  }
  // A filter change invalidates the current page, so the list restarts from the first design.
  const setFilter = (patch) => {
    setFilters((previous) => ({ ...previous, ...patch }))
    setPage({ offset: 0, data: null })
  }
  const family = useMemo(
    () => familyIndex?.families?.find((entry) => entry.family === filters.family),
    [familyIndex, filters.family],
  )
  const isModelMissing = (methodId) => !qcap.status.models.find((model) => model.key === methodId)?.present
  const modelsMissing = qcap.status && methods.some((methodId) => methodId.startsWith('qcap') && isModelMissing(methodId))
  const designPage = page.data
  const q3dNets = detail?.q3d?.names ?? []
  let splitCounts = ''
  if (family) {
    splitCounts = Object.entries(family.splits).map(([split, count]) => `${count} ${split}`).join(', ')
  }
  const toggleMethod = (methodId, checked) => {
    setMethods((current) => (checked ? [...current, methodId] : current.filter((id) => id !== methodId)))
  }

  return (
    <div className="cdb-page">
      <section className="cdb-browse" aria-label="Designs" data-qcap-dataset={!qcap.status ? 'loading' : present ? 'present' : 'missing'}>
        <h2>
          <Database size={15} aria-hidden="true" /> Q3D capacitance dataset
        </h2>
        <p className="muted cap-hint">
          SQuADDS_PlanarCapacitance: Ansys Q3D Maxwell matrices of planar layouts (350 µm silicon, zero-thickness metal), the
          data QCap was trained on.{' '}
          <a href="https://huggingface.co/datasets/SQuADDS/SQuADDS_PlanarCapacitance" target="_blank" rel="noreferrer">Dataset card</a>
        </p>
        {qcap.error && <p className="cap-error" role="alert">{qcap.error}</p>}
        <QcapStatus what="dataset" status={qcap.status} refresh={qcap.refresh} compact />
        {present && (
          <>
            <div className="cap-row cdb-filters">
              <label>
                Family
                <select className="sim-input" aria-label="Family" value={filters.family} onChange={(e) => setFilter({ family: e.target.value })}>
                  <option value="">All ({familyIndex?.labelled ?? '…'} with Q3D)</option>
                  {familyIndex?.families.map((entry) => (
                    <option key={entry.family} value={entry.family}>{entry.family} ({entry.labelled})</option>
                  ))}
                </select>
              </label>
              <label>
                Split
                <select className="sim-input" aria-label="Split" value={filters.split} onChange={(e) => setFilter({ split: e.target.value })}>
                  <option value="">Any</option>
                  {['train', 'val', 'test'].map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
              <label>
                Nets
                <input className="sim-input lp-short" type="text" inputMode="numeric" aria-label="Number of nets"
                  value={filters.n_conductors} onChange={(e) => setFilter({ n_conductors: e.target.value.replace(/\D/g, '') })}
                  title="Nets including ground" />
              </label>
              <label>
                <span><Search size={12} aria-hidden="true" /> Design id</span>
                <input className="sim-input" type="text" aria-label="Search design id" value={filters.search}
                  onChange={(e) => setFilter({ search: e.target.value })} />
              </label>
            </div>
            {family && (
              <p className="muted cap-hint">
                {family.family}: {family.designs} designs, {family.labelled} with a Q3D matrix,{' '}
                {splitCounts}; {family.n_conductors[0]}-{family.n_conductors[1]} nets.
              </p>
            )}
            {designPage && (
              <>
                <div className="sim-table-scroll cdb-list">
                  <table className="sim-table" aria-label="Designs">
                    <thead>
                      <tr><th>Design</th><th>Family</th><th>Split</th><th>Nets</th><th>Min gap (µm)</th></tr>
                    </thead>
                    <tbody>
                      {designPage.rows.map((row) => (
                        <tr key={row.design_id} className={row.design_id === picked ? 'picked' : undefined}
                          onClick={() => open(row.design_id)}
                          tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && open(row.design_id)}>
                          <td>{row.design_id}</td>
                          <td>{row.paper_family}</td>
                          <td>{row.split}</td>
                          <td>{row.n_conductors}</td>
                          <td>{row.min_gap_um === null ? '–' : row.min_gap_um.toFixed(1)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="cap-row">
                  <button type="button" className="btn btn-small" disabled={page.offset === 0}
                    onClick={() => setPage((previous) => ({ ...previous, offset: Math.max(0, previous.offset - PAGE) }))}>
                    Previous
                  </button>
                  <span className="muted">
                    {designPage.total ? pageRange(designPage) : 'No design matches'}
                  </span>
                  <button type="button" className="btn btn-small" disabled={designPage.offset + PAGE >= designPage.total}
                    onClick={() => setPage((previous) => ({ ...previous, offset: previous.offset + PAGE }))}>Next</button>
                </div>
              </>
            )}
          </>
        )}
      </section>

      <section className="cdb-detail" aria-label="Design">
        {error && <p className="cap-error" role="alert">{error}</p>}
        {!picked && present && <p className="muted">Pick a design to see its layout and Q3D matrix.</p>}
        {busy === 'design' && <p className="muted"><Loader2 className="spin" size={14} aria-hidden="true" /> Reading {picked}…</p>}
        {detail && (
          <>
            <h2>{detail.design.design_id}</h2>
            <p className="muted cap-hint">
              {detail.design.paper_family} · {detail.design.split} · {detail.design.n_conductors} nets ·{' '}
              chip {fmt(detail.design.chip_w_um)} × {fmt(detail.design.chip_h_um)} µm
              {detail.design.min_gap_um ? ` · smallest gap ${fmt(detail.design.min_gap_um)} µm` : ''}
              {detail.simulation ? ` · Q3D ${detail.simulation.passes_completed} passes, last change ${fmt(detail.simulation.delta_pct_final)} %` : ''}
            </p>
            <LayoutView layout={detail.layout} />
            <p className="muted cap-hint cdb-legend">
              {/* Q3D net 0 is ground, so conductor k is Q3D net k + 1. */}
              {detail.layout.conductors.map((conductor, k) => (
                <span key={conductor.name}>
                  <i style={{ background: COLORS[k % COLORS.length] }} /> {conductor.name} = {q3dNets[k + 1] ?? conductor.name}
                </span>
              ))}
            </p>
            {detail.q3d ? (
              <Matrix label="Q3D capacitance matrix (fF)" nets={detail.q3d.names} matrix={detail.q3d.matrix_fF} />
            ) : (
              <p className="muted cap-hint">The dataset holds no Q3D matrix for this design (a held-out test design).</p>
            )}
            <details>
              <summary>Generator options</summary>
              <pre className="cdb-params">{JSON.stringify(detail.params, null, 1)}</pre>
            </details>
            <div className="cap-row" role="group" aria-label="Methods">
              {METHODS.map((method) => (
                <label key={method.id} className="cap-choice">
                  <input type="checkbox" checked={methods.includes(method.id)}
                    onChange={(e) => toggleMethod(method.id, e.target.checked)} />
                  {method.label}
                </label>
              ))}
              <button type="button" className="btn btn-small btn-primary" onClick={run}
                disabled={busy === 'compare' || !methods.length || modelsMissing}>
                {busy === 'compare' ? <Loader2 className="spin" size={14} aria-hidden="true" /> : <Gauge size={14} aria-hidden="true" />} Compare
              </button>
            </div>
            {modelsMissing && <QcapStatus what="models" status={qcap.status} refresh={qcap.refresh} compact />}
            {busy === 'compare' && <p className="muted cap-hint">The first QCap run compiles its solver (up to a few minutes).</p>}
            {comparison && (
              <div className="cdb-compare">
                <Summary results={comparison.results} vs={comparison.vs} floor={comparison.coupling_floor_fF} />
                {Object.entries(comparison.results).map(([methodId, result]) => (
                  <div key={methodId}>
                    <h3>
                      {methodLabel(methodId)}
                      {result.seconds !== undefined && (
                        <span className="muted"> · {result.seconds.toFixed(1)} s{result.cached ? ' (cached)' : ''}</span>
                      )}
                    </h3>
                    {result.error ? <p className="cap-error">{result.error}</p> : (
                      <Matrix label={`${methodId} capacitance matrix (fF)`} nets={comparison.nets} matrix={result.matrix_fF}
                        reference={comparison.q3d} />
                    )}
                    {result.warnings?.length > 0 && (
                      <ul className="cap-hint cap-warnings">{result.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
                    )}
                  </div>
                ))}
                <p className="muted cap-hint">
                  Signal nets only (ground is the reference). Color: within 1 % of Q3D, 1-3 %, more. {comparison.notes.join(' ')}
                </p>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
