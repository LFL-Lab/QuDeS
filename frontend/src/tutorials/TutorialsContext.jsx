import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { loadActive, loadCompleted, loadPanelOpen, saveActive, saveCompleted, savePanelOpen } from './progress.js'

// App-wide tutorial state: the right-hand panel (open, and which tutorial), the guided tour in progress, and which
// tutorials are completed. It lives above <Routes> so a tour keeps running while the user moves between pages.
const TutorialsContext = createContext(null)

/**
 * The tutorials state, or null outside a provider. The sidebar then simply has no Tutorials button.
 *
 * @returns {?object} The context value of TutorialsProvider.
 */
export function useTutorialsOptional() {
  return useContext(TutorialsContext)
}

/**
 * The tutorials state.
 *
 * @returns {object} The context value of TutorialsProvider: the registry, the panel and tour state, and the
 *   functions that change them.
 * @throws {Error} When used outside a TutorialsProvider.
 */
export function useTutorials() {
  const context = useContext(TutorialsContext)
  if (!context) throw new Error('useTutorials must be used inside <TutorialsProvider>')
  return context
}

/**
 * Holds the tutorials state for the whole app.
 *
 * Exposes `window.__qudesTutorials.start(id)` and `.exit()` for the browser console and for the tutorial
 * automation in e2e/tutorials.
 *
 * @param {object} props
 * @param {object} props.registry The catalog from buildRegistry(). Passed in so tests can supply a tiny one.
 * @param {*} props.children The app.
 */
export function TutorialsProvider({ registry, children }) {
  const [panelOpen, setPanelOpen] = useState(loadPanelOpen)
  const [wide, setWide] = useState(false)
  const [view, setView] = useState('list') // 'list', or { id } for the tutorial the panel shows
  const [completed, setCompleted] = useState(loadCompleted)
  const [tour, setTour] = useState(() => {
    const active = loadActive()
    return active && registry.byId.has(active.id) ? { id: active.id, index: active.index, finished: false } : null
  })

  useEffect(() => savePanelOpen(panelOpen), [panelOpen])
  useEffect(() => saveCompleted(completed), [completed])
  useEffect(() => saveActive(tour && !tour.finished ? { id: tour.id, index: tour.index } : null), [tour])

  const openPanel = useCallback(() => setPanelOpen(true), [])
  const closePanel = useCallback(() => setPanelOpen(false), [])
  const togglePanel = useCallback(() => setPanelOpen((open) => !open), [])
  const showList = useCallback(() => setView('list'), [])
  const showTutorial = useCallback((id) => {
    setView({ id })
    setPanelOpen(true)
  }, [])

  const startTour = useCallback((id, index = 0) => {
    setTour({ id, index, finished: false })
    setPanelOpen(false)
  }, [])
  const exitTour = useCallback(() => setTour(null), [])
  const goToStep = useCallback((index) => setTour((current) => (current ? { ...current, index } : current)), [])
  const finishTour = useCallback((id) => {
    setCompleted((current) => new Set(current).add(id))
    setTour((current) => (current && current.id === id ? { ...current, finished: true } : current))
  }, [])
  const toggleCompleted = useCallback((id) => {
    setCompleted((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const resetProgress = useCallback(() => setCompleted(new Set()), [])

  useEffect(() => {
    window.__qudesTutorials = { start: startTour, exit: exitTour }
    return () => {
      delete window.__qudesTutorials
    }
  }, [startTour, exitTour])

  const value = useMemo(
    () => ({
      registry,
      panelOpen,
      wide,
      setWide,
      view,
      completed,
      tour,
      openPanel,
      closePanel,
      togglePanel,
      showList,
      showTutorial,
      startTour,
      exitTour,
      goToStep,
      finishTour,
      toggleCompleted,
      resetProgress,
    }),
    [
      registry,
      panelOpen,
      wide,
      view,
      completed,
      tour,
      openPanel,
      closePanel,
      togglePanel,
      showList,
      showTutorial,
      startTour,
      exitTour,
      goToStep,
      finishTour,
      toggleCompleted,
      resetProgress,
    ],
  )
  return <TutorialsContext.Provider value={value}>{children}</TutorialsContext.Provider>
}
