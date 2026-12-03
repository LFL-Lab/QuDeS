import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Sidebar from '../../components/Sidebar.jsx'
import { buildRegistry } from '../registry.js'
import { TutorialsProvider, useTutorials } from '../TutorialsContext.jsx'
import TutorialsPage from './TutorialsPage.jsx'
import TutorialsPanel from './TutorialsPanel.jsx'

// The Tutorials panel: opened from the sidebar, sections with progress, level filter, search that
// understands descriptions, and a detail view with "Guide me" + the written guide.
const T = (id, title, level, extra = {}) => ({
  id,
  title,
  summary: `${title} summary.`,
  level,
  minutes: 2,
  questions: [`how do I ${title.toLowerCase()}`, 'q2', 'q3', 'q4', 'q5'],
  steps: [
    { id: 's1', title: 'First', text: 'Click **Here**.' },
    { id: 's2', title: 'Second', text: 'Then there.', tip: 'A tip.' },
  ],
  ...extra,
})
const REG = buildRegistry([
  {
    id: 'one',
    title: 'Section one',
    order: 1,
    summary: 'About one.',
    tutorials: [
      T('dark-mode', 'Switch to dark mode', 'beginner', {
        questions: ['the screen is too bright', 'I want dark mode', 'q3', 'q4', 'q5'],
        prerequisites: [],
        troubleshooting: [{ problem: 'It changed back', fix: 'Use the same browser.' }],
        related: ['wave-port'],
      }),
      T('wave-port', 'Add a wave port', 'intermediate', { prerequisites: ['dark-mode'] }),
    ],
  },
  { id: 'two', title: 'Section two', order: 2, tutorials: [T('hard-one', 'A hard thing', 'advanced')] },
])

let api
function Probe() {
  api = useTutorials()
  return null
}
function setup() {
  return render(
    <MemoryRouter>
      <TutorialsProvider registry={REG}>
        <Probe />
        <Sidebar />
        <TutorialsPanel />
      </TutorialsProvider>
    </MemoryRouter>,
  )
}
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Tutorials' }))

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('sidebar entry', () => {
  it('toggles the panel and shows its state', () => {
    setup()
    const btn = screen.getByRole('button', { name: 'Tutorials' })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('tutorials-panel')).toBeNull()
    fireEvent.click(btn)
    expect(screen.getByTestId('tutorials-panel')).toBeInTheDocument()
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(screen.queryByTestId('tutorials-panel')).toBeNull()
  })
  it('remembers that the panel was open', () => {
    const { unmount } = setup()
    open()
    unmount()
    setup()
    expect(screen.getByTestId('tutorials-panel')).toBeInTheDocument()
  })
})

describe('sections', () => {
  it('lists sections with completion counts; the first is open', () => {
    setup()
    open()
    expect(screen.getByText('0 of 3 completed')).toBeInTheDocument()
    expect(screen.getByText('0/2')).toBeInTheDocument()
    expect(screen.getByTestId('tutorial-dark-mode')).toBeInTheDocument()
    expect(screen.queryByTestId('tutorial-hard-one')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Section two/ }))
    expect(screen.getByTestId('tutorial-hard-one')).toBeInTheDocument()
  })
  it('the level filter keeps only that level (and opens the sections)', () => {
    setup()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(screen.getByTestId('tutorial-hard-one')).toBeInTheDocument()
    expect(screen.queryByTestId('tutorial-dark-mode')).toBeNull()
  })
  it('shows completed tutorials with a check and counts them', () => {
    setup()
    open()
    fireEvent.click(screen.getByTestId('tutorial-dark-mode'))
    fireEvent.click(screen.getByRole('button', { name: 'Mark as done' }))
    fireEvent.click(screen.getByRole('button', { name: /All tutorials/ }))
    expect(screen.getByText('1 of 3 completed')).toBeInTheDocument()
    expect(within(screen.getByTestId('tutorial-dark-mode')).getByLabelText('Completed')).toBeInTheDocument()
  })
})

describe('search', () => {
  it('finds a tutorial from a description and says why', async () => {
    setup()
    open()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tutorials' }), { target: { value: 'my screen is too bright' } })
    const row = await screen.findByTestId('tutorial-dark-mode')
    expect(within(row).getByText(/the screen is too bright/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Search results' })).toBeInTheDocument()
  })
  it('explains an empty result and offers examples that fill the box', () => {
    setup()
    open()
    const box = screen.getByRole('textbox', { name: 'Search tutorials' })
    fireEvent.change(box, { target: { value: 'qqqq zzzz' } })
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /pending forever/ }))
    expect(box.value).toMatch(/pending forever/)
  })
  it('clearing the search brings the sections back', () => {
    setup()
    open()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tutorials' }), { target: { value: 'dark' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByText('0 of 3 completed')).toBeInTheDocument()
  })
})

describe('detail view', () => {
  it('shows the written guide: steps, tips, troubleshooting, related and prerequisites', () => {
    setup()
    open()
    fireEvent.click(screen.getByTestId('tutorial-wave-port'))
    const guide = screen.getByTestId('guide-article')
    expect(within(guide).getByText('First')).toBeInTheDocument()
    expect(within(guide).getByText('A tip.')).toBeInTheDocument()
    expect(within(guide).getByRole('button', { name: 'Switch to dark mode' })).toBeInTheDocument() // prerequisite link
    fireEvent.click(screen.getByRole('button', { name: /All tutorials/ }))
    fireEvent.click(screen.getByTestId('tutorial-dark-mode'))
    expect(screen.getByText('It changed back')).toBeInTheDocument()
    expect(screen.getByText('Add a wave port')).toBeInTheDocument() // related
  })
  it('"Guide me" starts the tour and closes the panel', () => {
    setup()
    open()
    fireEvent.click(screen.getByTestId('tutorial-dark-mode'))
    fireEvent.click(screen.getByRole('button', { name: /Guide me/ }))
    expect(api.tour).toEqual({ id: 'dark-mode', index: 0, finished: false })
    expect(screen.queryByTestId('tutorials-panel')).toBeNull()
  })
  it('links to the full-page guide', () => {
    setup()
    open()
    fireEvent.click(screen.getByTestId('tutorial-dark-mode'))
    expect(screen.getByRole('link', { name: /Full page/ })).toHaveAttribute('href', '/tutorials/dark-mode')
  })
  it('the panel can be widened and closed', () => {
    setup()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Widen the panel' }))
    expect(screen.getByTestId('tutorials-panel')).toHaveClass('wide')
    fireEvent.click(screen.getByRole('button', { name: 'Close tutorials' }))
    expect(screen.queryByTestId('tutorials-panel')).toBeNull()
  })
})

describe('full page', () => {
  it('on the full-page guide the button goes back to the side panel instead of offering "Full page" again', () => {
    render(
      <MemoryRouter initialEntries={['/', '/tutorials/dark-mode']} initialIndex={1}>
        <TutorialsProvider registry={REG}>
          <Probe />
          <Routes>
            <Route path="/tutorials/:id" element={<TutorialsPage />} />
          </Routes>
        </TutorialsProvider>
      </MemoryRouter>,
    )
    expect(screen.queryByRole('link', { name: /Full page/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Back to side panel/ }))
    expect(api.panelOpen).toBe(true)
    expect(api.view).toEqual({ id: 'dark-mode' })
  })
})

// The app loads the catalog the first time the panel or the page needs it.
describe('a catalog loaded on demand', () => {
  const renderLazy = (load) =>
    render(
      <MemoryRouter>
        <TutorialsProvider load={load}>
          <Probe />
          <Sidebar />
          <TutorialsPanel />
        </TutorialsProvider>
      </MemoryRouter>,
    )

  it('loads nothing until the panel opens, shows a loading line, then the sections', async () => {
    let resolve
    const load = vi.fn(() => new Promise((r) => (resolve = r)))
    renderLazy(load)
    expect(load).not.toHaveBeenCalled()
    open()
    expect(screen.getByText('Loading the tutorials…')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)
    resolve(REG)
    expect(await screen.findByText('0 of 3 completed')).toBeInTheDocument()
  })

  it('says when the catalog could not be loaded', async () => {
    renderLazy(vi.fn(() => Promise.reject(new Error('offline'))))
    open()
    expect(await screen.findByText(/The tutorials could not be loaded/)).toBeInTheDocument()
  })
})
