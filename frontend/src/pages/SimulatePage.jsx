import { Suspense, lazy } from 'react'
import { Link, Route, Routes, useLocation } from 'react-router-dom'
import Design from './Design.jsx'
import './SimulatePage.css'

// three.js is large, so the Mesh subtab loads it only when opened.
const MeshViewer = lazy(() => import('./MeshViewer.jsx'))

const SUBTABS = [
  { id: 'setup', to: '/simulate', label: 'Setup' },
  { id: 'mesh', to: '/simulate/mesh', label: 'Mesh' },
]

/**
 * The Simulate page, with two subtabs: Setup (/simulate) holds the design, its simulation settings and builds, and
 * Mesh (/simulate/mesh) shows the initial mesh made from the same design and settings.
 *
 * Only the open subtab is mounted. Switching keeps both the design, which lives in its singleton
 * (state/designState.js), and the settings, which live in storage.
 *
 * @returns {JSX.Element}
 */
export default function SimulatePage() {
  const { pathname } = useLocation()
  const active = pathname.replace(/\/+$/, '').endsWith('/mesh') ? 'mesh' : 'setup'
  return (
    <div className="simulate-shell">
      <nav className="simulate-subtabs" role="tablist" aria-label="Simulate">
        {SUBTABS.map((tab) => (
          <Link
            key={tab.id}
            to={tab.to}
            role="tab"
            aria-selected={active === tab.id}
            className={'simulate-subtab' + (active === tab.id ? ' active' : '')}
            data-tour={`simulate-subtab-${tab.id}`}
          >
            {tab.label}
          </Link>
        ))}
      </nav>
      <div className="simulate-body" role="tabpanel">
        <Routes>
          <Route index element={<Design />} />
          <Route
            path="mesh"
            element={
              <Suspense fallback={<p className="muted">Loading…</p>}>
                <MeshViewer />
              </Suspense>
            }
          />
        </Routes>
      </div>
    </div>
  )
}
