import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteBrowser from './RemoteBrowser.jsx'
import { api } from '../api/client.js'

const TREE = {
  '/scratch/alice': ['runs/', 'notes.txt'],
  '/scratch/alice/runs': ['chipA/'],
  '/scratch/alice/runs/chipA': [],
}

function ls(path) {
  const p = path.replace(/\/+$/, '')
  if (!(p in TREE)) return Promise.reject(new Error(`400 Cannot open ${p} on the cluster`))
  return Promise.resolve({
    path: p, parent: p.slice(0, p.lastIndexOf('/')) || '/', truncated: false,
    entries: TREE[p].map((n) => ({ name: n.replace(/\/$/, ''), dir: n.endsWith('/'), size: n.endsWith('/') ? null : 12 })),
  })
}

describe('RemoteBrowser', () => {
  beforeEach(() => {
    vi.spyOn(api.hpc, 'ls').mockImplementation(ls)
    vi.spyOn(api.hpc, 'mkdir').mockImplementation((parent, name) => {
      TREE[`${parent}/${name}`] = []
      TREE[parent].push(`${name}/`)
      return Promise.resolve({ path: `${parent}/${name}` })
    })
  })

  it('opens at the storage root when the folder does not exist yet; navigates and picks', async () => {
    const onPick = vi.fn()
    render(<RemoteBrowser root="/scratch/alice" start="/scratch/alice/aedt_runs" onPick={onPick} onClose={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: /runs/ }))
    expect(await screen.findByRole('button', { name: /chipA/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Up one folder' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: /chipA/ }))
    await screen.findByText('Empty folder.')
    fireEvent.click(screen.getByRole('button', { name: 'Use this folder' }))
    expect(onPick).toHaveBeenCalledWith('/scratch/alice/runs/chipA')
  })

  it('shows Loading while the fallback folder is read', async () => {
    let release
    const held = new Promise((resolve) => { release = resolve })
    api.hpc.ls.mockImplementation((path) => (path === '/scratch/alice' ? held.then(() => ls(path)) : ls(path)))
    render(<RemoteBrowser root="/scratch/alice" start="/scratch/alice/aedt_runs" onPick={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(api.hpc.ls).toHaveBeenCalledTimes(2))
    expect(screen.getByText(/Loading/)).toBeInTheDocument()
    release()
    await screen.findByText('notes.txt')
  })

  it('stays inside the storage place and makes new folders', async () => {
    render(<RemoteBrowser root="/scratch/alice" start="" onPick={() => {}} onClose={() => {}} />)
    await screen.findByText('notes.txt')
    expect(screen.getByRole('button', { name: 'Up one folder' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    fireEvent.change(screen.getByLabelText('New folder name'), { target: { value: 'fresh' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.hpc.mkdir).toHaveBeenCalledWith('/scratch/alice', 'fresh'))
    await screen.findByText('Empty folder.') // opened the new folder
  })
})

// A fresh fake cluster per test. api.hpc.ls(path) resolves to
// { path, parent, entries: [{name, dir, size}], truncated } like the backend
// (api/hpc.py), and rejects with "<status> <detail>" like api/client.js.
function fakeCluster(tree, extra = {}) {
  vi.spyOn(api.hpc, 'ls').mockImplementation((path) => {
    const p = path.replace(/\/+$/, '')
    if (extra[p]) return Promise.resolve(extra[p])
    if (!(p in tree)) return Promise.reject(new Error(`404 No such folder: ${p}`))
    return Promise.resolve({
      path: p, parent: p.slice(0, p.lastIndexOf('/')) || '/', truncated: false,
      entries: tree[p].map(([name, size]) => ({ name, dir: size === undefined, size: size ?? null })),
    })
  })
}

const ROOT = '/scratch/bob'
const TREE2 = {
  [ROOT]: [['proj'], ['small.txt', 12], ['mid.bin', 1536], ['big.aedtresults', 5 * 1024 ** 3]],
  [`${ROOT}/proj`]: [['a']],
  [`${ROOT}/proj/a`]: [],
}

function renderBrowser(props = {}) {
  const onPick = vi.fn()
  const onClose = vi.fn()
  const r = render(<RemoteBrowser root={ROOT} start="" onPick={onPick} onClose={onClose} {...props} />)
  return { onPick, onClose, ...r }
}

describe('RemoteBrowser: listing and navigation', () => {
  beforeEach(() => {
    fakeCluster(TREE2)
    vi.spyOn(api.hpc, 'mkdir').mockReset()
  })

  it('shows "Loading…" first, then folders as buttons and files with human-readable sizes', async () => {
    renderBrowser()
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /proj/ })).toBeInTheDocument()
    expect(screen.getByText('small.txt').parentElement).toHaveTextContent('12 B')
    expect(screen.getByText('mid.bin').parentElement).toHaveTextContent('1.5 KB')
    expect(screen.getByText('big.aedtresults').parentElement).toHaveTextContent('5.0 GB')
    expect(screen.queryByRole('button', { name: /small\.txt/ })).toBeNull() // files are not clickable
  })

  it('opens at `start` when it exists inside the root', async () => {
    renderBrowser({ start: `${ROOT}/proj` })
    expect(await screen.findByRole('button', { name: /^a$/ })).toBeInTheDocument()
    expect(api.hpc.ls).toHaveBeenCalledWith(`${ROOT}/proj`)
  })

  it('falls back to the root when the backend resolves `start` to somewhere outside it (e.g. a symlink)', async () => {
    fakeCluster(TREE2, { '/elsewhere': { path: '/home/bob', parent: '/home', entries: [], truncated: false } })
    renderBrowser({ start: '/elsewhere' })
    await screen.findByText('small.txt')
    expect(api.hpc.ls.mock.calls.map((c) => c[0])).toEqual(['/elsewhere', ROOT])
  })

  it('shows the error (without the HTTP status) when even the root cannot be listed', async () => {
    fakeCluster({})
    renderBrowser({ start: `${ROOT}/x` })
    expect(await screen.findByText(`No such folder: ${ROOT}`)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use this folder' })).toBeDisabled()
  })

  it('breadcrumbs show the path below the root and jump back up; Up goes to the parent', async () => {
    renderBrowser({ start: `${ROOT}/proj/a` })
    await screen.findByText('Empty folder.')
    const crumbs = screen.getByRole('navigation', { name: 'Folder path' })
    expect(crumbs).toHaveTextContent(`${ROOT}/proj/a`)
    expect(screen.getByText(`${ROOT}/proj/a`, { selector: '.rb-here' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'proj' }))
    // Now in proj: "a" is a folder in the list (and no longer a breadcrumb).
    await waitFor(() => expect(document.querySelector('.rb-item.dir')).toHaveTextContent('a'))
    expect(crumbs).toHaveTextContent(new RegExp(`^${ROOT}/proj$`))
    fireEvent.click(screen.getByRole('button', { name: 'Up one folder' }))
    await screen.findByText('small.txt')
    expect(api.hpc.ls).toHaveBeenLastCalledWith(ROOT)
    expect(screen.getByRole('button', { name: 'Up one folder' })).toBeDisabled()
  })

  it('the root crumb and Refresh re-list', async () => {
    renderBrowser({ start: `${ROOT}/proj` })
    await screen.findByRole('button', { name: /^a$/ })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(api.hpc.ls).toHaveBeenLastCalledWith(`${ROOT}/proj`))
    fireEvent.click(await screen.findByRole('button', { name: ROOT }))
    await screen.findByText('small.txt')
  })

  it('notes when the listing was cut off at 2000 entries', async () => {
    fakeCluster(TREE2, { [ROOT]: { path: ROOT, parent: '/scratch', entries: [], truncated: true } })
    renderBrowser()
    expect(await screen.findByText('Only the first 2000 entries are shown.')).toBeInTheDocument()
  })
})

describe('RemoteBrowser: closing', () => {
  beforeEach(() => fakeCluster(TREE2))

  it('closes on Escape, the X, Cancel, and a click on the backdrop - not a click inside', async () => {
    const { onClose, container } = renderBrowser()
    await screen.findByText('small.txt')
    fireEvent.mouseDown(screen.getByRole('dialog'))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.mouseDown(container.querySelector('.rb-backdrop'))
    expect(onClose).toHaveBeenCalledTimes(4)
  })

  it('stops listening for Escape once unmounted', async () => {
    const { onClose, unmount } = renderBrowser()
    await screen.findByText('small.txt')
    unmount()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('RemoteBrowser: new folder', () => {
  beforeEach(() => fakeCluster(TREE2))

  it('an empty name just closes the name box without calling the backend', async () => {
    const mkdir = vi.spyOn(api.hpc, 'mkdir').mockResolvedValue({ path: 'x' })
    mkdir.mockClear()
    renderBrowser()
    await screen.findByText('small.txt')
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    fireEvent.change(screen.getByLabelText('New folder name'), { target: { value: '   ' } })
    fireEvent.keyDown(screen.getByLabelText('New folder name'), { key: 'Enter' })
    expect(screen.queryByLabelText('New folder name')).toBeNull()
    expect(mkdir).not.toHaveBeenCalled()
  })

  it('Escape in the name box closes only the box, not the dialog', async () => {
    const { onClose } = renderBrowser()
    await screen.findByText('small.txt')
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    fireEvent.keyDown(screen.getByLabelText('New folder name'), { key: 'Escape' })
    expect(screen.queryByLabelText('New folder name')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows a mkdir error and keeps the name box open', async () => {
    vi.spyOn(api.hpc, 'mkdir').mockRejectedValue(new Error('409 Folder already exists'))
    renderBrowser()
    await screen.findByText('small.txt')
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    fireEvent.change(screen.getByLabelText('New folder name'), { target: { value: 'proj' } })
    fireEvent.keyDown(screen.getByLabelText('New folder name'), { key: 'Enter' })
    expect(await screen.findByText('Folder already exists')).toBeInTheDocument()
    expect(screen.getByLabelText('New folder name')).toHaveValue('proj')
  })

  it('trims the name before creating the folder', async () => {
    const mkdir = vi.spyOn(api.hpc, 'mkdir').mockResolvedValue({ path: `${ROOT}/proj` })
    renderBrowser()
    await screen.findByText('small.txt')
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    fireEvent.change(screen.getByLabelText('New folder name'), { target: { value: '  run7 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(mkdir).toHaveBeenCalledWith(ROOT, 'run7'))
  })
})
