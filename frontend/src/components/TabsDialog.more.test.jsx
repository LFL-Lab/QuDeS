import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

// Browser tabs dialog (TabsDialog.jsx) - the parts TabsDialog.test.jsx does not cover.
//
// Every browser tab of the app is in a workspace (workspace/workspace.js). Tabs in the same workspace are "connected":
// they share their work. The main workspace is called "Shared"; separate workspaces are kept in a registry in
// localStorage ('qudes.workspaces': { id: { name, created } }), and which one this tab is in lives in sessionStorage
// ('qudes.tab.workspace'), read once when the module loads.
// The dialog:
// - says whether this tab is connected (and with how many other tabs, by page name) or separate (and lets the user
//   rename that separate work - saved when the field loses focus);
// - "Separate this tab" makes a new workspace, from a copy of the current work or empty, and reloads the page;
// - lists every workspace with the tabs open in it; any other workspace has "Connect" (reloads into it); a separate
//   workspace no tab is in can be deleted after a confirmation.
// The other tabs come from useOtherTabs (workspace/tabs.js), mocked here to a fixed list.

const others = { list: [] }
vi.mock('../workspace/tabs.js', async (importActual) => ({
  ...(await importActual()),
  useOtherTabs: () => others.list,
}))

async function loadDialog(workspace = null) {
  if (workspace) sessionStorage.setItem('qudes.tab.workspace', workspace)
  vi.resetModules()
  return (await import('./TabsDialog.jsx')).default
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  others.list = []
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, pathname: '/', reload: vi.fn() } })
})
afterEach(() => vi.restoreAllMocks())

describe('a connected tab', () => {
  it('with no other tab says tabs opened from now on share its work', async () => {
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={() => {}} />)
    expect(screen.getByRole('region', { name: 'This tab' })).toHaveTextContent("Tabs opened from now on share its work and see each other's changes.")
    expect(screen.getByRole('heading', { name: 'Keep this tab separate' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Name of this work')).toBeNull()
  })

  it('names the other connected tabs by their page', async () => {
    others.list = [
      { tab: 't1', ws: 'main', page: '/design', title: '' },
      { tab: 't2', ws: 'main', page: '/simulate/mesh', title: '' },
      { tab: 't3', ws: 'wx', page: '/hpc', title: '' }, // in another workspace: not connected to this one
    ]
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={() => {}} />)
    expect(screen.getByRole('region', { name: 'This tab' })).toHaveTextContent('it shares its work with 2 other tabs (Design, Simulate - Mesh)')
  })

  it('one other tab is "1 other tab"', async () => {
    others.list = [{ tab: 't1', ws: 'main', page: '/hpc/x', title: '' }]
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={() => {}} />)
    expect(screen.getByRole('region', { name: 'This tab' })).toHaveTextContent('with 1 other tab (HPC)')
  })

  it('"starting empty" separates without copying the work', async () => {
    localStorage.setItem('qudes.layout.doc.v1', '{"tool":"metal"}')
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: /starting empty/ }))
    fireEvent.click(screen.getByRole('button', { name: /Separate this tab/ }))
    const ws = sessionStorage.getItem('qudes.tab.workspace')
    expect(ws).toMatch(/^w/)
    expect(localStorage.getItem(`qudes.ws.${ws}/qudes.layout.doc.v1`)).toBeNull()
    expect(JSON.parse(localStorage.getItem('qudes.workspaces'))[ws].name).toBe('Separate 1')
    expect(window.location.reload).toHaveBeenCalled()
  })

  it('the shared work is "this tab" and has no Connect button; a separate one with a tab open cannot be deleted', async () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wbusy: { name: 'Busy trial', created: 1 } }))
    others.list = [{ tab: 't9', ws: 'wbusy', page: '/schematic', title: '' }]
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={() => {}} />)
    const list = screen.getByRole('region', { name: 'Connect this tab' })
    const [shared, busy] = within(list).getAllByRole('listitem')
    expect(shared).toHaveClass('current')
    expect(shared).toHaveTextContent('Shared (the tabs connected together)this tab')
    expect(within(shared).queryByRole('button')).toBeNull()
    expect(busy).toHaveTextContent('1 open tab: Schematic')
    expect(within(busy).queryByRole('button', { name: /Delete/ })).toBeNull()
    fireEvent.click(within(busy).getByRole('button', { name: /Connect/ }))
    expect(sessionStorage.getItem('qudes.tab.workspace')).toBe('wbusy')
    expect(window.location.reload).toHaveBeenCalled()
  })

  it('deleting asks first, and keeps the work when the user says no', async () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wold: { name: 'Old trial', created: 1 } }))
    localStorage.setItem('qudes.ws.wold/qudes.layout.doc.v1', '{}')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={() => {}} />)
    const list = screen.getByRole('region', { name: 'Connect this tab' })
    expect(within(list).getByText('no tab open')).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Delete Old trial' }))
    expect(confirm).toHaveBeenCalledWith('Delete "Old trial" and the work kept in it?')
    expect(localStorage.getItem('qudes.ws.wold/qudes.layout.doc.v1')).toBe('{}')
  })

  it('both close buttons call onClose', async () => {
    const onClose = vi.fn()
    const TabsDialog = await loadDialog()
    render(<TabsDialog onClose={onClose} />)
    for (const b of screen.getAllByRole('button', { name: 'Close' })) fireEvent.click(b)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('a separate tab', () => {
  beforeEach(() => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wmine: { name: 'My trial', created: 1 }, wother: { name: 'Other', created: 2 } }))
  })

  it('says its work is its own, and with which other tabs it shares it', async () => {
    others.list = [{ tab: 't1', ws: 'wmine', page: '/design', title: '' }]
    const TabsDialog = await loadDialog('wmine')
    render(<TabsDialog onClose={() => {}} />)
    const here = screen.getByRole('region', { name: 'This tab' })
    expect(here).toHaveTextContent('This tab works separately, together with 1 other tab (Design): its schematic, design')
    expect(screen.getByRole('heading', { name: 'Start other separate work in this tab' })).toBeInTheDocument()
    const mine = within(screen.getByRole('region', { name: 'Connect this tab' })).getByText('My trial').closest('li')
    expect(mine).toHaveTextContent('this tab and 1 open tab: Design')
    expect(within(mine).queryByRole('button')).toBeNull() // neither connect nor delete for its own workspace
  })

  it('renames its work when the name field loses focus; a blank name keeps the old one', async () => {
    const TabsDialog = await loadDialog('wmine')
    render(<TabsDialog onClose={() => {}} />)
    const name = screen.getByLabelText('Name of this work')
    expect(name).toHaveValue('My trial')
    fireEvent.change(name, { target: { value: '  Flip-chip try  ' } })
    expect(JSON.parse(localStorage.getItem('qudes.workspaces')).wmine.name).toBe('My trial') // not yet
    fireEvent.blur(name)
    expect(JSON.parse(localStorage.getItem('qudes.workspaces')).wmine.name).toBe('Flip-chip try')
    fireEvent.change(name, { target: { value: '   ' } })
    fireEvent.blur(name)
    expect(JSON.parse(localStorage.getItem('qudes.workspaces')).wmine.name).toBe('Flip-chip try')
  })

  it('can connect back to the shared work', async () => {
    const TabsDialog = await loadDialog('wmine')
    render(<TabsDialog onClose={() => {}} />)
    const shared = within(screen.getByRole('region', { name: 'Connect this tab' })).getByText('Shared').closest('li')
    expect(within(shared).queryByRole('button', { name: /Delete/ })).toBeNull() // the shared work is never deleted
    fireEvent.click(within(shared).getByRole('button', { name: /Connect/ }))
    expect(sessionStorage.getItem('qudes.tab.workspace')).toBe('main')
    expect(window.location.reload).toHaveBeenCalled()
  })
})
