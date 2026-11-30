import { Suspense, lazy } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import Sidebar from './components/Sidebar.jsx'
import DrcSecurityAlert from './components/DrcSecurityAlert.jsx'
import AskTextHost from './components/AskTextHost.jsx'
import AssistantPanel, { AssistantNotices } from './assistant/AssistantPanel.jsx'
import { AssistantProvider } from './assistant/AssistantContext.jsx'
import Home from './pages/Home.jsx'
import ComponentBuilder from './pages/ComponentBuilder.jsx'
import Layout from './pages/Layout.jsx'
import GdsFab from './pages/GdsFab.jsx'
import Schematic from './pages/Schematic.jsx'
import Results from './pages/Results.jsx'
import SimulatePage from './pages/SimulatePage.jsx'
import ModulesPage from './pages/ModulesPage.jsx'
import TrackerPage from './pages/TrackerPage.jsx'
import TourRunner from './tutorials/engine/TourRunner.jsx'
import CommandPalette from './components/CommandPalette.jsx'
import StatusBar from './components/StatusBar.jsx'
import Toaster from './components/Toaster.jsx'
import TutorialsPage from './tutorials/panel/TutorialsPage.jsx'
import TutorialsPanel from './tutorials/panel/TutorialsPanel.jsx'
import { TutorialsProvider } from './tutorials/TutorialsContext.jsx'
import { registry } from './tutorials/index.js'
import DemoFrame from './demo/DemoBanner.jsx'
import './App.css'

// The terminal (xterm.js) is large, so the HPC page loads only when it is opened.
const Hpc = lazy(() => import('./pages/Hpc.jsx'))
// The knowledge docs (Markdown and KaTeX) load when the page is opened.
const KnowledgePage = lazy(() => import('./knowledge/KnowledgePage.jsx'))

// What the lazy pages show while their code loads.
function loadingFallback() {
  return <p className="muted">Loading…</p>
}

/**
 * The app shell: the sidebar, the routed page with the status bar under it, the tutorials and assistant panels, and the
 * overlays (the tour, the command palette, the toasts and the assistant's notices).
 */
function Shell() {
  return (
    <TutorialsProvider registry={registry}>
      <AssistantProvider>
        <div className="app-shell">
          <a className="skip-link" href="#main-content">
            Skip to content
          </a>
          <Sidebar />
          {/* The page, with the status bar under it. */}
          <div className="app-main">
            <main className="app-content" id="main-content" tabIndex={-1}>
              <DrcSecurityAlert />
              <AskTextHost />
              <Routes>
                <Route path="/" element={<Home />} />
                <Route path="/schematic" element={<Schematic />} />
                <Route path="/design" element={<Layout />} />
                <Route path="/gds4fab" element={<GdsFab />} />
                <Route path="/design/builder" element={<ComponentBuilder />} />
                {/* Simulate has two subtabs: Setup (/simulate) and Mesh (/simulate/mesh). */}
                <Route path="/simulate/*" element={<SimulatePage />} />
                <Route path="/mesh" element={<Navigate to="/simulate/mesh" replace />} />
                {/* Modules has one subtab per focused workflow, such as LOM at /modules/lom. */}
                <Route path="/modules/*" element={<ModulesPage />} />
                <Route path="/results" element={<Results />} />
                <Route path="/tracker" element={<TrackerPage />} />
                <Route path="/tutorials" element={<TutorialsPage />} />
                <Route path="/tutorials/:id" element={<TutorialsPage />} />
                {['/knowledge', '/knowledge/:id'].map((path) => (
                  <Route
                    key={path}
                    path={path}
                    element={
                      <Suspense fallback={loadingFallback()}>
                        <KnowledgePage />
                      </Suspense>
                    }
                  />
                ))}
                <Route
                  path="/hpc"
                  element={
                    <Suspense fallback={loadingFallback()}>
                      <Hpc />
                    </Suspense>
                  }
                />
              </Routes>
            </main>
            <StatusBar />
          </div>
          <TutorialsPanel />
          <AssistantPanel />
        </div>
        <TourRunner />
        <CommandPalette />
        <Toaster />
        <AssistantNotices />
      </AssistantProvider>
    </TutorialsProvider>
  )
}

/** The app. In the static demo build a banner stays above it on every page (demo/DemoBanner.jsx). */
export default function App() {
  return (
    <DemoFrame>
      <Shell />
    </DemoFrame>
  )
}
