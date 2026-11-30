import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import Sidebar from './Sidebar.jsx'

// Sidebar: the app's main nav (Home, Schematic, Design, GDS 4 Fab, Simulate, Modules, Results, Simulation Tracker, HPC, Knowledge) with the
// current route highlighted (.active), and the theme toggle in the footer.
function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Sidebar />
    </MemoryRouter>,
  )
}

describe('Sidebar', () => {
  beforeEach(() => localStorage.clear())

  it('lists the pages in order with their routes (Mesh is a subtab of Simulate)', () => {
    renderAt('/')
    const nav = screen.getByRole('navigation', { name: 'Main navigation' })
    const links = within(nav).getAllByRole('link')
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Home', '/'],
      ['Schematic', '/schematic'],
      ['Design', '/design'],
      ['GDS 4 Fab', '/gds4fab'],
      ['Simulate', '/simulate'],
      ['Modules', '/modules'],
      ['Results', '/results'],
      ['Simulation Tracker', '/tracker'],
      ['HPC', '/hpc'],
      ['Knowledge', '/knowledge'],
    ])
    expect(screen.getByText('QuDeS')).toBeInTheDocument()
  })

  it('groups the pages under Build, Analyze and Help, with Home alone at the top', () => {
    renderAt('/')
    const groups = screen.getAllByRole('region')
    expect(groups.map((g) => [g.getAttribute('aria-label'), within(g).queryAllByRole('link').map((a) => a.textContent)])).toEqual([
      ['Start', ['Home']],
      ['Build', ['Schematic', 'Design', 'GDS 4 Fab']],
      ['Analyze', ['Simulate', 'Modules', 'Results', 'Simulation Tracker', 'HPC']],
      ['Help', ['Knowledge']],
    ])
    expect([...document.querySelectorAll('.sidebar-heading')].map((h) => h.textContent)).toEqual(['Build', 'Analyze', 'Help'])
  })

  it('closes Knowledge on a second click, back to the page it was opened from', () => {
    function Where() {
      const l = useLocation()
      return <output data-testid="where">{l.pathname}</output>
    }
    render(
      <MemoryRouter initialEntries={['/simulate/mesh']}>
        <Sidebar />
        <Where />
      </MemoryRouter>,
    )
    const knowledge = () => screen.getByRole('link', { name: 'Knowledge' })
    fireEvent.click(knowledge())
    expect(screen.getByTestId('where')).toHaveTextContent('/knowledge')
    expect(knowledge()).toHaveClass('active')
    fireEvent.click(knowledge())
    expect(screen.getByTestId('where')).toHaveTextContent('/simulate/mesh')
    expect(knowledge()).not.toHaveClass('active')
  })

  it('starts expanded, collapses to the rail and back, and remembers the choice in this browser', () => {
    const { unmount } = renderAt('/')
    const nav = screen.getByRole('navigation', { name: 'Main navigation' })
    expect(nav).toHaveClass('is-wide')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(nav).toHaveClass('is-rail')
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false')
    expect(localStorage.getItem('qudes.sidebar.collapsed')).toBe('1')
    // the rail keeps every page and its name
    expect(within(nav).getAllByRole('link')).toHaveLength(10)
    unmount()
    renderAt('/design')
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toHaveClass('is-rail')
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toHaveClass('is-wide')
    expect(localStorage.getItem('qudes.sidebar.collapsed')).toBe('0')
  })

  it('shows the tools as icon buttons, each with a tooltip', () => {
    renderAt('/')
    expect(screen.getByRole('button', { name: 'Report Bug' })).toHaveAttribute('title', 'Report a bug')
    expect(screen.getByRole('button', { name: 'Request Feature' })).toHaveAttribute('title', 'Request a feature')
    expect(screen.getByRole('button', { name: 'Appearance' })).toHaveAttribute('title', expect.stringMatching(/^Appearance: surface style, color scheme/))
    for (const tool of document.querySelectorAll('.sidebar-footer button')) expect(tool.getAttribute('title')).toBeTruthy()
  })

  it.each([
    ['/', 'Home'],
    ['/schematic', 'Schematic'],
    ['/design', 'Design'],
    ['/gds4fab', 'GDS 4 Fab'],
    ['/simulate', 'Simulate'],
    ['/simulate/mesh', 'Simulate'],
    ['/modules/lom', 'Modules'],
    ['/results', 'Results'],
    ['/tracker', 'Simulation Tracker'],
    ['/hpc', 'HPC'],
    ['/knowledge/qcap', 'Knowledge'],
  ])('at %s only "%s" is marked active', (path, label) => {
    renderAt(path)
    for (const link of screen.getAllByRole('link')) {
      expect(link).toHaveClass('sidebar-link')
      if (link.textContent === label) expect(link).toHaveClass('active')
      else expect(link).not.toHaveClass('active')
    }
  })

  it('matches Home exactly ("end"), so it is not active on other pages', () => {
    renderAt('/simulate')
    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveClass('active')
  })

  it('keeps a page highlighted on its nested routes', () => {
    renderAt('/hpc/jobs')
    expect(screen.getByRole('link', { name: 'HPC' })).toHaveClass('active')
  })

  it('has the theme toggle in the footer', () => {
    renderAt('/')
    expect(screen.getByRole('button', { name: /Switch to (dark|light) mode/ })).toBeInTheDocument()
  })

  it('shows the app version under the theme toggle', async () => {
    vi.spyOn(api, 'info').mockResolvedValue({ app_version: '1.2.0+20260101.1200' })
    renderAt('/')
    expect(await screen.findByTestId('app-version')).toHaveTextContent('v1.2.0')
    expect(screen.getByTestId('app-version')).toHaveAttribute('title', 'QuDeS 1.2.0+20260101.1200')
  })

  it('marks a source checkout as dev', async () => {
    vi.spyOn(api, 'info').mockResolvedValue({ app_version: '0.9.0+dev' })
    renderAt('/')
    expect(await screen.findByTestId('app-version')).toHaveTextContent('v0.9.0 (dev)')
  })
})
