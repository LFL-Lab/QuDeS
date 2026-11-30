import { Suspense, lazy } from 'react'
import { Link, Navigate, Route, Routes, useLocation } from 'react-router-dom'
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

/** The modules in the order of the list on the left; `help` is each entry's tooltip. */
export const SUBTABS = [
  { id: 'lom', to: '/modules/lom', label: 'LOM',
    help: 'Qubit parameters from a capacitance simulation (Q3D, Palace electrostatic): lumped-oscillator model' },
  { id: 'epr', to: '/modules/epr', label: 'EPR',
    help: 'Qubit parameters from an eigenmode simulation (HFSS, Palace): energy-participation quantization' },
  { id: 'blackbox', to: '/modules/blackbox', label: 'Black-box quantization',
    help: 'Modes, κ, χ / ZZ and Purcell T1 from a driven simulation with the junctions as ports (HFSS, Palace)' },
  { id: 'transmon', to: '/modules/transmon', label: 'Transmon design',
    help: 'Target f01, α / EJ, EC, SQUID asymmetry, couplings -> the junction, CΣ, couplers and flux line to draw' },
  { id: 'coherence', to: '/modules/coherence', label: 'Coherence',
    help: 'Fast T1 / T2 budget of a transmon circuit: Purcell, lines, flux line, surface loss, quasiparticles, 1/f and photon noise' },
  { id: 'surface-loss', to: '/modules/surface-loss', label: 'Surface loss',
    help: 'TLS participation of a CPW or pad pair' },
  { id: 'meander', to: '/modules/meander', label: 'Meander resonator',
    help: "Resonances of a meandered CPW resonator as N coupled lines (L. Chen's thesis, §3.4-3.5): from a resonator of the loaded design, whose meander and connecting lines are found from its geometry, or by hand from typed L and C matrices" },
  { id: 'qcap', to: '/modules/qcap', label: 'QCap capacitance',
    help: "Capacitance matrix of picked components of the Design tab's design, from SQuADDS's QCap network" },
  { id: 'capacitance-db', to: '/modules/capacitance-db', label: 'Capacitance database',
    help: "SQuADDS's Q3D capacitance dataset (QCap's training data): browse it, and compare QCap with Q3D on a design" },
]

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
