import { Suspense, lazy } from 'react'
import { Link, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { SUBTABS } from './modulesSubtabs.js'
import './ModulesPage.css'

// Each module is loaded only when its subtab is opened.
const SurfaceLossPage = lazy(() => import('./SurfaceLossPage.jsx'))
const JunctionAdmittancePage = lazy(() => import('./JunctionAdmittancePage.jsx'))
const LomPage = lazy(() => import('./LomPage.jsx'))
const EprPage = lazy(() => import('./EprPage.jsx'))
const TransmonDesignPage = lazy(() => import('./TransmonDesignPage.jsx'))
const CoherencePage = lazy(() => import('./CoherencePage.jsx'))
const QcapCapacitancePage = lazy(() => import('./QcapCapacitancePage.jsx'))
const CapacitanceDatabasePage = lazy(() => import('./CapacitanceDatabasePage.jsx'))
const MeanderPage = lazy(() => import('./MeanderPage.jsx'))

/** A lazily loaded module page with the loading line shown meanwhile. */
function lazyElement(Page) {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Page />
    </Suspense>
  )
}

/**
 * The Modules page: focused workflows for one kind of structure, beside the general Ansys and Palace simulations of
 * the Simulate page.
 *
 * Each entry of the list on the left opens one module at /modules/<id>, and /modules opens the first.
 *
 * - Quantization of a finished Ansys or Palace simulation: LOM from a capacitance matrix (LomPage.jsx), EPR from an
 *   eigenmode solve (EprPage.jsx), and Black-box quantization from a driven solve with the junctions as ports
 *   (JunctionAdmittancePage.jsx; the path /modules/admittance also opens it).
 * - Transmon design: target qubit parameters to the circuit to draw (TransmonDesignPage.jsx).
 * - Coherence: a T1 / T2 budget of a transmon circuit (CoherencePage.jsx).
 * - Surface loss: TLS participation of a CPW or pad pair, analytic beside a Palace cross-section
 *   (SurfaceLossPage.jsx).
 * - Meander resonator: L. Chen's coupled-line model of a meandered CPW, in two modes: from a resonator of the loaded
 *   design (MeanderFromDesign.jsx) or by hand (MeanderChenPage.jsx), switched in MeanderPage.jsx.
 * - QCap capacitance: the capacitance matrix of picked components of the Design tab's design, from SQuADDS's QCap
 *   network (QcapCapacitancePage.jsx).
 * - Capacitance database: the Q3D dataset QCap was trained on, with QCap beside Q3D on any of its designs
 *   (CapacitanceDatabasePage.jsx).
 *
 * @returns {JSX.Element}
 */
export default function ModulesPage() {
  const { pathname } = useLocation()
  const path = pathname.replace(/\/+$/, '')
  const active = SUBTABS.find((tab) => path.endsWith(`/${tab.id}`))?.id ?? null
  return (
    <div className="modules-shell">
      <nav className="modules-subtabs" role="tablist" aria-label="Modules" aria-orientation="vertical">
        {SUBTABS.map((tab) => (
          <Link
            key={tab.id}
            to={tab.to}
            role="tab"
            aria-selected={active === tab.id}
            className={'modules-subtab' + (active === tab.id ? ' active' : '')}
            data-tour={`modules-subtab-${tab.id}`}
            title={tab.help}
          >
            {tab.label}
          </Link>
        ))}
      </nav>
      <div className="modules-body" role="tabpanel">
        <Routes>
          <Route index element={<Navigate to={SUBTABS[0].to} replace />} />
          <Route path="transmon" element={lazyElement(TransmonDesignPage)} />
          <Route path="coherence" element={lazyElement(CoherencePage)} />
          <Route path="meander" element={lazyElement(MeanderPage)} />
          <Route path="surface-loss" element={lazyElement(SurfaceLossPage)} />
          <Route path="lom" element={lazyElement(LomPage)} />
          <Route path="epr" element={lazyElement(EprPage)} />
          <Route path="qcap" element={lazyElement(QcapCapacitancePage)} />
          <Route path="capacitance-db" element={lazyElement(CapacitanceDatabasePage)} />
          <Route path="admittance" element={<Navigate to="/modules/blackbox" replace />} />
          <Route path="blackbox" element={lazyElement(JunctionAdmittancePage)} />
        </Routes>
      </div>
    </div>
  )
}
