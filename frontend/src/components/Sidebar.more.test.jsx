import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Sidebar footer and the Tutorials button - the parts Sidebar.test.jsx (navigation, version) leaves out.
//
// - Tutorials: shown only inside the app's TutorialsProvider (useTutorialsOptional() is null elsewhere); it toggles the
//   right-hand tutorials panel and is pressed / active while the panel is open.
// - Report Bug / Request Feature open the report dialog of that kind.
// - Browser tabs: "Browser tabs" when this tab is alone, "Connected tabs (n)" counting itself when other tabs share
//   its workspace, "Separate: <name>" (with the unlink look) when this tab works separately. It opens the tabs dialog.

const tut = { value: null }
vi.mock('../tutorials/TutorialsContext.jsx', () => ({ useTutorialsOptional: () => tut.value }))
const others = { list: [] }
vi.mock('../workspace/tabs.js', async (importActual) => ({ ...(await importActual()), useOtherTabs: () => others.list }))

// The app's modules are loaded fresh for each render (the workspace module reads which workspace this tab is in when it
// loads), so the API client is mocked on that fresh copy.
let api
async function renderAt(path, { workspace = null } = {}) {
  if (workspace) sessionStorage.setItem('qudes.tab.workspace', workspace)
  vi.resetModules()
  api = (await import('../api/client.js')).api
  vi.spyOn(api, 'info').mockResolvedValue({ app_version: '1.0.0' })
  vi.spyOn(api.reports, 'list').mockResolvedValue({ items: [] })
  const { default: Sidebar } = await import('./Sidebar.jsx')
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Sidebar />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  tut.value = null
  others.list = []
})
afterEach(() => vi.restoreAllMocks())

describe('Sidebar: tutorials', () => {
  it('has no Tutorials button outside the tutorials provider', async () => {
    await renderAt('/')
    expect(screen.queryByRole('button', { name: 'Tutorials' })).toBeNull()
  })

  it('toggles the tutorials panel and shows when it is open', async () => {
    const togglePanel = vi.fn()
    tut.value = { panelOpen: true, togglePanel }
    await renderAt('/')
    const button = screen.getByRole('button', { name: 'Tutorials' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(button).toHaveAttribute('aria-controls', 'tutorials-panel')
    expect(button).toHaveClass('active')
    fireEvent.click(button)
    expect(togglePanel).toHaveBeenCalled()
  })

  it('is not pressed while the panel is closed', async () => {
    tut.value = { panelOpen: false, togglePanel: () => {} }
    await renderAt('/')
    expect(screen.getByRole('button', { name: 'Tutorials' })).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('Sidebar: footer buttons', () => {
  it('Report Bug and Request Feature open the report dialog of that kind', async () => {
    await renderAt('/')
    fireEvent.click(screen.getByRole('button', { name: 'Report Bug' }))
    expect(screen.getByRole('dialog', { name: 'Report a bug' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Request Feature' }))
    expect(screen.getByRole('dialog', { name: 'Request a feature' })).toBeInTheDocument()
  })

})

describe('Sidebar: browser tabs button', () => {
  it('alone it says "Browser tabs" and opens the tabs dialog', async () => {
    await renderAt('/')
    const button = screen.getByRole('button', { name: 'Browser tabs' })
    expect(button).toHaveAttribute('title', 'Connect or separate the browser tabs of the app')
    fireEvent.click(button)
    expect(screen.getByRole('dialog', { name: 'Browser tabs' })).toBeInTheDocument()
  })

  it('counts this tab and the other tabs connected to it (not tabs of other workspaces)', async () => {
    others.list = [
      { tab: 'a', ws: 'main', page: '/' },
      { tab: 'b', ws: 'main', page: '/design' },
      { tab: 'c', ws: 'wx', page: '/hpc' },
    ]
    await renderAt('/')
    // the count also shows as a badge on the icon
    expect(screen.getByRole('button', { name: 'Connected tabs (3)' })).toHaveAttribute('data-count', '3')
  })

  it('alone there is no count badge', async () => {
    await renderAt('/')
    expect(screen.getByRole('button', { name: 'Browser tabs' })).not.toHaveAttribute('data-count')
  })

  it('a separate tab shows the name of its work', async () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wmine: { name: 'My trial', created: 1 } }))
    await renderAt('/', { workspace: 'wmine' })
    const button = screen.getByRole('button', { name: 'Separate: My trial' })
    expect(button).toHaveClass('sidebar-separate')
    expect(button).toHaveAttribute('title', 'This tab works separately (My trial); click to connect it to other tabs')
  })
})
