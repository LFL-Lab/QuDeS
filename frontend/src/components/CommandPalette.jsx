import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  BookOpen,
  Bug,
  ChartLine,
  ClipboardList,
  GraduationCap,
  Home as HomeIcon,
  Layers,
  Lightbulb,
  Link2,
  Moon,
  Palette,
  PanelLeft,
  PencilRuler,
  Puzzle,
  Search,
  Server,
  Shapes,
  Sparkles,
  Workflow,
} from 'lucide-react'
import { effectiveTheme, getAppearance, setAppearance } from '../appearance/appearance.js'
import { useTutorialsOptional } from '../tutorials/TutorialsContext.jsx'
import { useAssistantOptional } from '../assistant/AssistantContext.jsx'
import { SUBTABS as MODULE_PAGES } from '../pages/modulesSubtabs.js'
import './CommandPalette.css'
import { COMMAND_EVENT, OPEN_EVENT } from './commandEvents.js'
import { isPaletteKey, keepsShortcut, shortcutKeys } from './paletteShortcut.js'

export { COMMAND_EVENT, OPEN_EVENT }
const RECENT_KEY = 'qudes.palette.recent'
const MAX_RECENT = 5
// The most matches a query lists.
const MAX_RESULTS = 60

// Match scores, best first. A label match scores between LABEL_INSIDE_SCORE - 99 and LABEL_INSIDE_SCORE by position.
const LABEL_START_SCORE = 300
const LABEL_INSIDE_SCORE = 200
const ALL_WORDS_IN_LABEL_SCORE = 100
const KEYWORD_SCORE = 50

/**
 * A command that the sidebar runs: it answers the "qudes:command" event, so the palette needs no handle on the
 * sidebar's dialogs.
 */
const sidebarCommand = (id) => () => window.dispatchEvent(new CustomEvent(COMMAND_EVENT, { detail: { id } }))

function pageCommands() {
  const page = (to, label, icon, keywords = '') => ({ id: `page:${to}`, group: 'Pages', label, icon, keywords, to })
  return [
    page('/', 'Home', HomeIcon, 'start overview'),
    page('/schematic', 'Schematic', Workflow, 'circuit scikit-rf josephsoncircuits scqubits netlist'),
    page('/design', 'Design', PencilRuler, 'layout chip qiskit metal gdsfactory gdswell drc'),
    page('/gds4fab', 'GDS 4 Fab', Layers, 'gds fabrication mask foundry klayout'),
    page('/simulate', 'Simulate', Shapes, 'ansys hfss q3d palace ports setup'),
    page('/simulate/mesh', 'Simulate: Mesh', Shapes, 'mesh viewer gmsh'),
    page('/modules', 'Modules', Puzzle, 'calculators'),
    page('/results', 'Results', ChartLine, 's-parameters convergence aedt export'),
    page('/tracker', 'Simulation Tracker', ClipboardList, 'jobs runs history saved'),
    page('/hpc', 'HPC', Server, 'cluster slurm jobs queue terminal'),
    page('/knowledge', 'Knowledge', BookOpen, 'docs solvers how it works'),
  ]
}

function moduleCommands() {
  return MODULE_PAGES.map((m) => ({ id: `module:${m.id}`, group: 'Modules', label: m.label, icon: Puzzle, keywords: m.help || '', to: m.to }))
}

function actionCommands({ tutorials, assistant }) {
  const list = [
    {
      id: 'action:theme',
      group: 'Actions',
      label: 'Switch light / dark mode',
      icon: Moon,
      keywords: 'theme dark light night',
      run: () => setAppearance({ mode: effectiveTheme(getAppearance()) === 'dark' ? 'light' : 'dark' }),
    },
    { id: 'action:appearance', group: 'Actions', label: 'Appearance: style, color scheme and accessibility', icon: Palette, keywords: 'flat soft vivid color palette contrast larger text', run: sidebarCommand('appearance') },
    { id: 'action:sidebar', group: 'Actions', label: 'Collapse or expand the sidebar', icon: PanelLeft, keywords: 'rail narrow wide', run: sidebarCommand('toggle-sidebar') },
    { id: 'action:bug', group: 'Actions', label: 'Report a bug', icon: Bug, keywords: 'issue problem crash', run: sidebarCommand('report-bug') },
    { id: 'action:feature', group: 'Actions', label: 'Request a feature', icon: Lightbulb, keywords: 'idea suggestion', run: sidebarCommand('request-feature') },
    { id: 'action:tabs', group: 'Actions', label: 'Connect or separate browser tabs', icon: Link2, keywords: 'workspace separate', run: sidebarCommand('browser-tabs') },
  ]
  if (tutorials) list.push({ id: 'action:tutorials', group: 'Actions', label: 'Show or hide the tutorials panel', icon: GraduationCap, keywords: 'help guide learn', run: tutorials.togglePanel })
  if (assistant) list.push({ id: 'action:assistant', group: 'Actions', label: 'Show or hide the assistant', icon: Sparkles, keywords: 'claude ai chat help', run: assistant.toggle })
  return list
}

function tutorialCommands(tutorials) {
  if (!tutorials?.registry) return []
  return tutorials.registry.tutorials.map((t) => ({
    id: `tutorial:${t.id}`,
    group: 'Tutorials',
    label: t.title,
    icon: GraduationCap,
    keywords: [t.sectionTitle, ...(t.keywords || [])].join(' '),
    run: () => tutorials.showTutorial(t.id),
  }))
}

/**
 * How well a query matches a command.
 *
 * A match in the label beats one in the keywords, and an earlier one beats a later one. Every word of the query must
 * appear somewhere in the label, the group or the keywords.
 *
 * @param {{label: string, group: string, keywords?: string}} cmd the command.
 * @param {string} query what was typed.
 * @returns {number|null} the score (higher is better; 0 for an empty query), or null when the command does not match.
 */
export function matchScore(cmd, query) {
  const needle = query.trim().toLowerCase()
  if (!needle) return 0
  const label = cmd.label.toLowerCase()
  const haystack = `${label} ${cmd.group.toLowerCase()} ${(cmd.keywords || '').toLowerCase()}`
  const words = needle.split(/\s+/)
  if (!words.every((word) => haystack.includes(word))) return null
  const position = label.indexOf(needle)
  if (position === 0) return LABEL_START_SCORE
  if (position > 0) return LABEL_INSIDE_SCORE - Math.min(position, 99)
  if (words.every((word) => label.includes(word))) return ALL_WORDS_IN_LABEL_SCORE
  return KEYWORD_SCORE
}

function readRecent() {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

function saveRecent(id) {
  try {
    const next = [id, ...readRecent().filter((r) => r !== id)].slice(0, MAX_RECENT)
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // No storage: nothing is remembered.
  }
}

/** The small label at the right of a result: what picking it does. */
function kindLabel(cmd) {
  if (cmd.to) return 'Go to'
  if (cmd.group === 'Tutorials') return 'Tutorial'
  return 'Run'
}

/**
 * One search box that finds any page, any Modules calculator, the app's actions and every tutorial, and runs the one
 * picked.
 *
 * It opens with Ctrl+K (Cmd+K on a Mac; not inside a terminal, a text field or a text area, which keep it) or the
 * sidebar's Search, which sends OPEN_EVENT. The arrows move, Enter runs, Tab stays in the box and Escape closes and gives
 * the focus back to where it was. With an empty box the last few commands come first.
 *
 * @returns {JSX.Element|null} nothing while the palette is closed.
 */
export default function CommandPalette() {
  const navigate = useNavigate()
  const tutorials = useTutorialsOptional()
  const assistant = useAssistantOptional()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const opener = useRef(null)
  const listRef = useRef(null)
  const inputRef = useRef(null)

  const show = useCallback(() => {
    opener.current = document.activeElement
    setQuery('')
    setActive(0)
    setOpen(true)
  }, [])
  const close = useCallback(() => {
    setOpen(false)
    const back = opener.current
    if (back && typeof back.focus === 'function' && document.contains(back)) back.focus()
  }, [])

  useEffect(() => {
    const onKey = (e) => {
      if (isPaletteKey(e)) {
        // A terminal and a text field keep Ctrl+K (the shell and the text delete to the end of the line with it).
        if (keepsShortcut(e.target)) return
        e.preventDefault()
        if (open) close()
        else show()
      }
    }
    const onOpen = () => show()
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_EVENT, onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_EVENT, onOpen)
    }
  }, [open, show, close])

  // The tutorials are listed once their catalog has loaded; opening the palette loads it.
  useEffect(() => {
    if (open && tutorials && !tutorials.registry) tutorials.loadRegistry?.().catch(() => {})
  }, [open, tutorials])

  const all = useMemo(
    () => [...pageCommands(), ...moduleCommands(), ...actionCommands({ tutorials, assistant }), ...tutorialCommands(tutorials)],
    [tutorials, assistant],
  )

  const results = useMemo(() => {
    if (!query.trim()) {
      const byId = new Map(all.map((c) => [c.id, c]))
      const recent = readRecent()
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((c) => ({ ...c, group: 'Recent' }))
      const seen = new Set(recent.map((c) => c.id))
      return [...recent, ...all.filter((c) => c.group !== 'Tutorials' && !seen.has(c.id))]
    }
    // Best matches first within each group, and the group with the best match first.
    const hits = all
      .map((c, i) => ({ c, i, s: matchScore(c, query) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .slice(0, MAX_RESULTS)
    const groupRank = new Map()
    hits.forEach((hit, rank) => {
      if (!groupRank.has(hit.c.group)) groupRank.set(hit.c.group, rank)
    })
    return hits.sort((a, b) => groupRank.get(a.c.group) - groupRank.get(b.c.group)).map((x) => x.c)
    // `open` is a dependency so the recent list is read again each time the box opens empty.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, query, open])

  useEffect(() => setActive(0), [query])
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const run = (cmd) => {
    if (!cmd) return
    saveRecent(cmd.id)
    setOpen(false)
    if (cmd.to) navigate(cmd.to)
    else cmd.run?.()
  }

  const onDialogKey = (e) => {
    if (e.key === 'Tab') {
      // The dialog is modal: Tab and Shift+Tab stay on its one control.
      e.preventDefault()
      inputRef.current?.focus()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((a) => Math.min(a + 1, results.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(a - 1, 0))
    } else if (e.key === 'Home') {
      e.preventDefault()
      setActive(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      setActive(results.length - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(results[active])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation() // the page behind has its own Escape (the Design canvas clears its measurements)
      close()
    }
  }
  // A press on the heading, the footer or the padding must not take the focus from the box.
  const keepInputFocus = (e) => {
    if (e.target.tagName !== 'INPUT') e.preventDefault()
  }

  if (!open) return null
  const optionId = (i) => `cmdk-option-${i}`
  const closeOnBackdrop = (event) => {
    if (event.target === event.currentTarget) close()
  }
  let lastGroup = null
  return (
    <div className="cmdk-backdrop" onMouseDown={closeOnBackdrop}>
      <div
        className="cmdk"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={onDialogKey}
        onMouseDown={keepInputFocus}
      >
        <div className="cmdk-search">
          <Search size={16} aria-hidden="true" />
          <input
            autoFocus
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-activedescendant={results.length ? optionId(active) : undefined}
            aria-autocomplete="list"
            aria-label="Search pages, calculators, actions and tutorials"
            placeholder="Search pages, calculators, actions and tutorials"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>Esc</kbd>
        </div>
        <ul className="cmdk-list" id="cmdk-list" role="listbox" aria-label="Results" ref={listRef}>
          {results.length === 0 && <li className="cmdk-empty">Nothing matches &ldquo;{query}&rdquo;.</li>}
          {results.map((c, i) => {
            const head = c.group !== lastGroup ? c.group : null
            lastGroup = c.group
            const Icon = c.icon
            return (
              <li key={`${c.group}:${c.id}`} role="presentation">
                {head && (
                  <div className="cmdk-group" aria-hidden="true">
                    {head}
                  </div>
                )}
                <div
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === active}
                  className={'cmdk-item' + (i === active ? ' active' : '')}
                  onMouseMove={() => {
                    if (i !== active) setActive(i)
                  }}
                  onClick={() => run(c)}
                >
                  {Icon && <Icon size={15} aria-hidden="true" />}
                  <span className="cmdk-label">{c.label}</span>
                  <span className="cmdk-kind">{kindLabel(c)}</span>
                </div>
              </li>
            )
          })}
        </ul>
        <div className="cmdk-foot" aria-hidden="true">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>Enter</kbd> open
          </span>
          <span>
            {shortcutKeys().map((k) => (
              <kbd key={k}>{k}</kbd>
            ))}{' '}
            open this anywhere
          </span>
        </div>
      </div>
    </div>
  )
}
