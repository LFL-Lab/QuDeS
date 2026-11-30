import { useEffect, useRef, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { BookOpen, Bug, ChartLine, ChevronsLeft, ChevronsRight, ClipboardList, Link2, Unlink, GraduationCap, Home as HomeIcon, Layers, Lightbulb, Palette, PencilRuler, Puzzle, Search, Server, Shapes, Sparkles, Workflow } from 'lucide-react'
import AppearanceDialog from './AppearanceDialog.jsx'
import { useTutorialsOptional } from '../tutorials/TutorialsContext.jsx'
import { useAssistantOptional } from '../assistant/AssistantContext.jsx'
import ReportDialog from './ReportDialog.jsx'
import ThemeToggle from './ThemeToggle.jsx'
import TabsDialog from './TabsDialog.jsx'
import { useOtherTabs } from '../workspace/tabs.js'
import { currentWorkspace, isSeparate, setPage, workspaceName } from '../workspace/workspace.js'
import VersionTag from './VersionTag.jsx'
import { COMMAND_EVENT, OPEN_EVENT } from './commandEvents.js'
import { shortcutKeys, shortcutText } from './paletteShortcut.js'
import './Sidebar.css'

// The pages in the order of the usual workflow, in groups under a small heading, with Home alone at the top. The Help
// group (Tutorials, Knowledge, Assistant) is written out in the component, since two of its entries are buttons that
// open a panel.
const NAV_GROUPS = [
  { items: [{ to: '/', label: 'Home', icon: HomeIcon, end: true }] },
  {
    heading: 'Build',
    items: [
      { to: '/schematic', label: 'Schematic', icon: Workflow },
      { to: '/design', label: 'Design', icon: PencilRuler },
      { to: '/gds4fab', label: 'GDS 4 Fab', icon: Layers },
    ],
  },
  {
    heading: 'Analyze',
    items: [
      { to: '/simulate', label: 'Simulate', icon: Shapes },
      { to: '/modules', label: 'Modules', icon: Puzzle },
      { to: '/results', label: 'Results', icon: ChartLine },
      { to: '/tracker', label: 'Simulation Tracker', icon: ClipboardList },
      { to: '/hpc', label: 'HPC', icon: Server },
    ],
  },
]

// The sidebar is either expanded, with icon and name side by side, or collapsed to a narrow rail with the name under the
// icon. The choice is kept per browser.
const COLLAPSED_KEY = 'qudes.sidebar.collapsed'

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

const ICON = { size: 18, strokeWidth: 1.75, 'aria-hidden': true }
const linkClass = ({ isActive }) => 'sidebar-link' + (isActive ? ' active' : '')

/** One page of the navigation, highlighted while it is the current page. */
function PageLink({ to, label, icon: Icon, end, onClick }) {
  return (
    <li>
      <NavLink to={to} end={end} className={linkClass} onClick={onClick}>
        <Icon className="sidebar-icon" {...ICON} />
        <span className="sidebar-label">{label}</span>
      </NavLink>
    </li>
  )
}

/** A group of navigation entries under a small heading. */
function Group({ heading, children }) {
  return (
    <section className="sidebar-group" aria-label={heading || 'Start'}>
      {heading && (
        <div className="sidebar-heading" aria-hidden="true">
          {heading}
        </div>
      )}
      <ul>{children}</ul>
    </section>
  )
}

/**
 * The app's main navigation: the pages in workflow order, the Help entries, and the tool buttons at the bottom.
 *
 * The tools report a bug, request a feature, connect or separate browser tabs, and set the
 * appearance. The command palette can open them by name through COMMAND_EVENT.
 */
export default function Sidebar() {
  const tutorials = useTutorialsOptional()
  const assistant = useAssistantOptional()
  const [report, setReport] = useState(null) // 'bug', 'feature' or null
  const [tabsOpen, setTabsOpen] = useState(false)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const others = useOtherTabs().filter((t) => t.ws === currentWorkspace())
  // Publish the current page so the other tabs can list which page each one shows.
  const location = useLocation()
  useEffect(() => setPage(location.pathname), [location.pathname])
  // Knowledge behaves like the panel buttons: a second click goes back to the page it was opened from.
  const navigate = useNavigate()
  const beforeKnowledge = useRef('/')
  const inKnowledge = location.pathname === '/knowledge' || location.pathname.startsWith('/knowledge/')
  useEffect(() => {
    if (!inKnowledge) beforeKnowledge.current = location.pathname + location.search
  }, [inKnowledge, location.pathname, location.search])
  const toggleKnowledge = (e) => {
    if (!inKnowledge) return
    e.preventDefault()
    navigate(beforeKnowledge.current)
  }

  const [collapsed, setCollapsed] = useState(readCollapsed)
  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1')
      } catch {
        // No storage, as in a private window: the choice lasts for this visit only.
      }
      return !c
    })
  }
  // The command palette (CommandPalette.jsx) opens the sidebar's tools by name.
  useEffect(() => {
    const onCommand = (e) => {
      const id = e.detail?.id
      if (id === 'report-bug') setReport('bug')
      else if (id === 'request-feature') setReport('feature')
      else if (id === 'appearance') setAppearanceOpen(true)
      else if (id === 'browser-tabs') setTabsOpen(true)
      else if (id === 'toggle-sidebar') toggleCollapsed()
    }
    window.addEventListener(COMMAND_EVENT, onCommand)
    return () => window.removeEventListener(COMMAND_EVENT, onCommand)
  })
  const apart = isSeparate() // this tab keeps its own workspace
  const workspaceLabel = apart ? workspaceName(currentWorkspace()) : ''
  let tabsLabel = 'Browser tabs'
  if (apart) tabsLabel = `Separate: ${workspaceLabel}`
  else if (others.length) tabsLabel = `Connected tabs (${others.length + 1})`

  return (
    <nav className={'sidebar ' + (collapsed ? 'is-rail' : 'is-wide')} aria-label="Main navigation">
      <div className="sidebar-brand">
        <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={30} height={30} title="QuDeS" />
        <span className="sidebar-name">QuDeS</span>
        <button
          type="button"
          className="sidebar-collapse"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar to a narrow rail'}
        >
          {collapsed ? <ChevronsRight size={14} strokeWidth={2} aria-hidden /> : <ChevronsLeft size={16} strokeWidth={1.75} aria-hidden />}
        </button>
      </div>
      <button
        type="button"
        className="sidebar-search"
        onClick={() => window.dispatchEvent(new Event(OPEN_EVENT))}
        title={`Find a page, calculator, action or tutorial (${shortcutText()})`}
      >
        <Search size={15} aria-hidden="true" />
        <span className="sidebar-search-label">Search</span>
        <kbd aria-hidden="true">{shortcutKeys().join(' ')}</kbd>
      </button>
      <div className="sidebar-list">
        {NAV_GROUPS.map((group, i) => (
          <Group key={i} heading={group.heading}>
            {group.items.map((item) => (
              <PageLink key={item.to} {...item} />
            ))}
          </Group>
        ))}
        <Group heading="Help">
          {tutorials && (
            <li>
              <button
                type="button"
                className={'sidebar-link sidebar-button' + (tutorials.panelOpen ? ' active' : '')}
                onClick={tutorials.togglePanel}
                aria-pressed={tutorials.panelOpen}
                aria-controls="tutorials-panel"
              >
                <GraduationCap className="sidebar-icon" {...ICON} />
                <span className="sidebar-label">Tutorials</span>
              </button>
            </li>
          )}
          <PageLink to="/knowledge" label="Knowledge" icon={BookOpen} onClick={toggleKnowledge} />
          {assistant && (
            <li>
              <button
                type="button"
                className={'sidebar-link sidebar-button' + (assistant.open ? ' active' : '')}
                onClick={assistant.toggle}
                aria-pressed={assistant.open}
                aria-controls="assistant-panel"
              >
                <Sparkles className="sidebar-icon" {...ICON} />
                <span className="sidebar-label">Assistant</span>
              </button>
            </li>
          )}
        </Group>
      </div>
      {/* The tools: small icon buttons, named by a hidden label (screen readers, tests) and explained by their tooltip. */}
      <div className="sidebar-footer">
        <button type="button" className="sidebar-tool" onClick={() => setReport('bug')} title="Report a bug">
          <Bug {...ICON} />
          <span className="sidebar-sr">Report Bug</span>
        </button>
        <button type="button" className="sidebar-tool" onClick={() => setReport('feature')} title="Request a feature">
          <Lightbulb {...ICON} />
          <span className="sidebar-sr">Request Feature</span>
        </button>
        <button
          type="button"
          className={'sidebar-tool sidebar-tabs' + (apart ? ' sidebar-separate' : '')}
          data-tour="sidebar-tabs"
          onClick={() => setTabsOpen(true)}
          data-count={!apart && others.length ? others.length + 1 : undefined}
          title={apart ? `This tab works separately (${workspaceLabel}); click to connect it to other tabs` : 'Connect or separate the browser tabs of the app'}
        >
          {apart ? <Unlink {...ICON} /> : <Link2 {...ICON} />}
          <span className="sidebar-sr">{tabsLabel}</span>
        </button>
        <button
          type="button"
          className="sidebar-tool"
          data-tour="sidebar-appearance"
          onClick={() => setAppearanceOpen(true)}
          title="Appearance: surface style, color scheme, light or dark, accessibility mode"
        >
          <Palette {...ICON} />
          <span className="sidebar-sr">Appearance</span>
        </button>
        <ThemeToggle />
        <VersionTag />
      </div>
      {appearanceOpen && <AppearanceDialog onClose={() => setAppearanceOpen(false)} />}
      {report && <ReportDialog kind={report} onClose={() => setReport(null)} />}
      {tabsOpen && <TabsDialog onClose={() => setTabsOpen(false)} />}
    </nav>
  )
}
