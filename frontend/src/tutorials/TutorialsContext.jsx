import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { loadActive, loadCompleted, loadPanelOpen, saveActive, saveCompleted, savePanelOpen } from './progress.js'

// App-wide tutorial state: the right-hand panel (open, and which tutorial), the guided tour in progress, and which
// tutorials are completed. It lives above <Routes> so a tour keeps running while the user moves between pages.
//
// The catalog is large (every step of every tutorial, which search also needs), so the app does not load it at start.
// It loads the first time something needs it: the panel opens, a tour starts or resumes, the /tutorials page or the
// command palette opens, or the assistant opens a tutorial. Until then `registry` is null.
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
 * @returns {object} The context value of TutorialsProvider: the registry (null until it has loaded), loadRegistry(),
 *   the panel and tour state, and the functions that change them.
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
 * @param {?object} [props.registry] The catalog from buildRegistry(), when it is at hand (tests pass a tiny one).
 * @param {?function(): Promise<object>} [props.load] Loads the catalog when it is first needed (the app's way).
 * @param {*} props.children The app.
 */
export function TutorialsProvider({ registry: given = null, load = null, children }) {
  const [loaded, setLoaded] = useState(null)
  const registry = given ?? loaded
  const loading = useRef(null)
  const [panelOpen, setPanelOpen] = useState(loadPanelOpen)
  const [wide, setWide] = useState(false)
  const [view, setView] = useState('list') // 'list', or { id } for the tutorial the panel shows
  const [completed, setCompleted] = useState(loadCompleted)
  const [tour, setTour] = useState(() => {
    const active = loadActive()
    return active ? { id: active.id, index: active.index, finished: false } : null
  })

  // The catalog, loaded once; the promise resolves to it (or to null when there is no way to load it).
  const loadRegistry = useCallback(() => {
    if (registry) return Promise.resolve(registry)
    if (!loading.current) {
      loading.current = (load ? load() : Promise.resolve(null)).then(
        (catalog) => {
          setLoaded(catalog)
          return catalog
        },
        (error) => {
          loading.current = null // a later need tries again
          throw error
        },
      )
    }
    return loading.current
  }, [registry, load])

  // An open panel or a tour (also one resumed from the last visit) needs the catalog.
  useEffect(() => {
    if (!registry && (panelOpen || tour)) loadRegistry().catch(() => {})
  }, [registry, panelOpen, tour, loadRegistry])
  // A tour of a tutorial the catalog does not have (removed since the last visit) is dropped.
  useEffect(() => {
    if (registry && tour && !registry.byId.has(tour.id)) setTour(null)
  }, [registry, tour])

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
      loadRegistry,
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
      loadRegistry,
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
