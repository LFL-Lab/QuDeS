import { Suspense, lazy } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import Sidebar from './components/Sidebar.jsx'
import DrcSecurityAlert from './components/DrcSecurityAlert.jsx'
import AskTextHost from './components/AskTextHost.jsx'
import AssistantPanel, { AssistantNotices } from './assistant/AssistantPanel.jsx'
import { AssistantProvider } from './assistant/AssistantContext.jsx'
import Home from './pages/Home.jsx'
import './pageStyles.js'
import TourRunner from './tutorials/engine/TourRunner.jsx'
import CommandPalette from './components/CommandPalette.jsx'
import StatusBar from './components/StatusBar.jsx'
import Toaster from './components/Toaster.jsx'
import TutorialsPanel from './tutorials/panel/TutorialsPanel.jsx'
import { TutorialsProvider } from './tutorials/TutorialsContext.jsx'
import DemoFrame from './demo/DemoBanner.jsx'
import './App.css'

// Every page but Home loads when it is first opened, so the first screen downloads only the shell and Home.
const ComponentBuilder = lazy(() => import('./pages/ComponentBuilder.jsx'))
const Layout = lazy(() => import('./pages/Layout.jsx'))
const GdsFab = lazy(() => import('./pages/GdsFab.jsx'))
const Schematic = lazy(() => import('./pages/Schematic.jsx'))
const Results = lazy(() => import('./pages/Results.jsx'))
const SimulatePage = lazy(() => import('./pages/SimulatePage.jsx'))
const ModulesPage = lazy(() => import('./pages/ModulesPage.jsx'))
const TrackerPage = lazy(() => import('./pages/TrackerPage.jsx'))
const TutorialsPage = lazy(() => import('./tutorials/panel/TutorialsPage.jsx'))
const Hpc = lazy(() => import('./pages/Hpc.jsx'))
const KnowledgePage = lazy(() => import('./knowledge/KnowledgePage.jsx'))

// The tutorial catalog loads the first time it is needed (see TutorialsContext.jsx).
const loadTutorials = () => import('./tutorials/index.js').then((catalog) => catalog.registry)

// What a page shows while its code loads.
function loadingFallback() {
  return <p className="muted">Loading…</p>
}

/**
 * The app shell: the sidebar, the routed page with the status bar under it, the tutorials and assistant panels, and the
 * overlays (the tour, the command palette, the toasts and the assistant's notices).
 */
function Shell() {
  return (
    <TutorialsProvider load={loadTutorials}>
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
              <Suspense fallback={loadingFallback()}>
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
                  <Route path="/knowledge" element={<KnowledgePage />} />
                  <Route path="/knowledge/:id" element={<KnowledgePage />} />
                  <Route path="/hpc" element={<Hpc />} />
                </Routes>
              </Suspense>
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
