// The HPC page (src/pages/Hpc.jsx), part 1: site defaults, login, the
// remote folder (storage place + subfolder), partition / account dropdowns and
// the settings kept in localStorage. Submit / preview / resources are in
// Hpc.submit.test.jsx, the Solve dropdown in Hpc.solve.test.jsx and the jobs
// table in Hpc.jobs.test.jsx. The mocks live in src/test-utils/hpcPage.jsx.
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { login, mockHpcApi, pushStatus, renderHpc, saved, SITE, STORE_KEY, USER_INFO } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const input = (label) => screen.getByLabelText(label)
const field = (name) => screen.getByText(name, { selector: '.hpc-field > span' }).parentElement
const remotePath = () => document.querySelector('.hpc-remote-path')

let m
beforeEach(() => {
  localStorage.clear()
  m = mockHpcApi()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('site config defaults', () => {
  it('fills host, port, subfolder and default partition from /hpc/config when nothing is saved', async () => {
    renderHpc()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Host' })).toHaveValue('login.cluster.edu'))
    expect(within(field('Port')).getByRole('spinbutton')).toHaveValue(2222)
    expect(input('Subfolder')).toHaveValue('aedt_runs')
    expect(input('Partition')).toHaveValue('main')
    await waitFor(() => expect(saved()).toMatchObject({ host: 'login.cluster.edu', port: 2222, subfolder: 'aedt_runs', slurm: { partition: 'main' } }))
  })

  it('keeps a saved host together with its own port, and a saved subfolder', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ host: 'other.edu', port: 22, subfolder: 'mine' }))
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    await waitFor(() => expect(input('Partition')).toHaveValue('main'))
    expect(screen.getByRole('combobox', { name: 'Host' })).toHaveValue('other.edu')
    expect(within(field('Port')).getByRole('spinbutton')).toHaveValue(22) // not the site's 2222
    expect(input('Subfolder')).toHaveValue('mine')
  })

  it('pre-fills the setup commands from the site config while the built-in default is untouched', async () => {
    m.config.mockResolvedValue({ ...SITE, default_setup: 'module purge\nmodule load ansysedt/25.2' })
    renderHpc()
    const box = () => screen.getByLabelText(/Setup commands/)
    await waitFor(() => expect(box()).toHaveValue('module purge\nmodule load ansysedt/25.2'))
    await waitFor(() => expect(saved().slurm.setup).toBe('module purge\nmodule load ansysedt/25.2')) // persisted by an effect
  })

  it('keeps setup commands the user changed, even when the site has a default', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ slurm: { setup: 'module load mine' } }))
    m.config.mockResolvedValue({ ...SITE, default_setup: 'module load site' })
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    await waitFor(() => expect(input('Partition')).toHaveValue('main'))
    expect(screen.getByLabelText(/Setup commands/)).toHaveValue('module load mine')
  })

  it('keeps a setup box the user cleared empty when the site has a default', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ setupEdited: { slurm: true, palace: false }, slurm: { setup: '' } }))
    m.config.mockResolvedValue({ ...SITE, default_setup: 'module load site' })
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    await waitFor(() => expect(input('Partition')).toHaveValue('main'))
    expect(screen.getByLabelText(/Setup commands/)).toHaveValue('')
  })

  it('keeps a saved partition that is on the site list, replaces one that is not', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ slurm: { partition: 'gpu' } }))
    const { unmount } = renderHpc()
    await waitFor(() => expect(input('Partition')).toHaveValue('gpu'))
    unmount()
    localStorage.setItem(STORE_KEY, JSON.stringify({ slurm: { partition: 'retired_queue' } }))
    renderHpc()
    await waitFor(() => expect(input('Partition')).toHaveValue('main'))
  })

  it('lists partitions by name only, with the purpose as the tooltip', async () => {
    renderHpc()
    const sel = await screen.findByRole('combobox', { name: 'Partition' })
    const opts = within(sel).getAllByRole('option')
    expect(opts.map((o) => o.textContent)).toEqual(['main', 'gpu', 'bigmem'])
    expect(opts.map((o) => o.title)).toEqual(['General CPU jobs', 'GPU nodes', 'Up to 1 TB per node'])
    await waitFor(() => expect(sel).toHaveAttribute('title', 'General CPU jobs'))
    fireEvent.change(sel, { target: { value: 'gpu' } })
    expect(sel).toHaveAttribute('title', 'GPU nodes')
    expect(saved().slurm.partition).toBe('gpu')
  })

  it('falls back to a free-text partition when the site lists none (or the config fails)', async () => {
    m.config.mockRejectedValue(new Error('500 no site.json'))
    renderHpc()
    const box = within(field('Partition')).getByRole('textbox')
    fireEvent.change(box, { target: { value: 'debug' } })
    expect(saved().slurm.partition).toBe('debug')
    expect(screen.queryByRole('combobox', { name: 'Partition' })).toBeNull()
  })
})

describe('login', () => {
  it('sends the trimmed host/user, numeric port, key and the password (null when blank)', async () => {
    renderHpc()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Host' })).toHaveValue('login.cluster.edu'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Host' }), { target: { value: '__new__' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'New host' }), { target: { value: '  login.cluster.edu ' } })
    fireEvent.change(within(field('User')).getByRole('textbox'), { target: { value: ' alice ' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: /Connect/ }))
    await waitFor(() => expect(m.connect).toHaveBeenCalledWith({
      host: 'login.cluster.edu', port: 2222, user: 'alice', key_path: '', password: 'pw',
    }))
    fireEvent.click(screen.getByRole('button', { name: /Connect/ }))
    await waitFor(() => expect(m.connect).toHaveBeenLastCalledWith(expect.objectContaining({ password: null })))
  })

  it('never saves the password with the page settings, nor anywhere else in the browser', async () => {
    renderHpc()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Host' })).toHaveValue('login.cluster.edu'))
    fireEvent.change(within(field('User')).getByRole('textbox'), { target: { value: 'alice' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw-not-to-keep' } })
    fireEvent.click(screen.getByRole('button', { name: /Connect/ }))
    await waitFor(() => expect(m.connect).toHaveBeenCalled())
    expect(screen.getByLabelText('Password')).toHaveValue('')
    const stored = [localStorage, sessionStorage].flatMap((store) =>
      Object.keys(store).map((key) => store.getItem(key)))
    expect(stored.join('\n')).not.toContain('pw-not-to-keep')
    expect(JSON.parse(localStorage.getItem(STORE_KEY)).user).toBe('alice')  // the settings themselves are saved
  })

  it('shows a failed connect in the error banner without the HTTP status code', async () => {
    m.connect.mockRejectedValue(new Error('401 Authentication failed'))
    localStorage.setItem(STORE_KEY, JSON.stringify({ user: 'alice' }))
    renderHpc()
    await waitFor(() => expect(screen.getByRole('button', { name: /Connect/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Connect/ }))
    expect(await screen.findByText('Authentication failed')).toHaveClass('banner-error')
  })

  it('Disconnect calls the API; a disconnected status clears the accounts and folders', async () => {
    renderHpc()
    login()
    await screen.findByRole('combobox', { name: 'Account' })
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/ }))
    await waitFor(() => expect(m.disconnect).toHaveBeenCalled())
    pushStatus({ state: 'disconnected' })
    expect(screen.queryByRole('combobox', { name: 'Account' })).toBeNull()
    expect(remotePath()).toHaveTextContent('listed after you connect')
  })

  it('shows the site reference card only when logged in to the site host', async () => {
    m.config.mockResolvedValue({ ...SITE, resources: { title: 'Cluster specs', tables: [{ title: 'Partitions', partitions: true }] } })
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    expect(screen.queryByText('Cluster specs')).toBeNull()
    login('elsewhere.edu')
    expect(screen.queryByText('Cluster specs')).toBeNull()
    login(SITE.host)
    expect(await screen.findByText('Cluster specs')).toBeInTheDocument()
  })
})

describe('multi-line boxes', () => {
  it('Setup commands and Extra #SBATCH lines show 5 lines, then scroll', async () => {
    renderHpc()
    await screen.findByDisplayValue('login.cluster.edu')
    expect(screen.getByLabelText(/Setup commands/)).toHaveAttribute('rows', '5')
    expect(screen.getByLabelText(/Extra #SBATCH/)).toHaveAttribute('rows', '5')
  })
})

describe('before login', () => {
  it('has no storage places yet: the folder parts wait for the login', async () => {
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    const storage = input('Storage')
    expect(storage).toBeDisabled()
    expect(within(storage).getByRole('option')).toHaveTextContent('Connect first')
    expect(within(field('Remote folder')).getByRole('button', { name: /Browse/ })).toBeDisabled()
    expect(remotePath()).toHaveTextContent('Your home, scratch and project folders are listed after you connect.')
    expect(input('Account')).toHaveAttribute('placeholder', 'listed after you connect')
    expect(m.userInfo).not.toHaveBeenCalled()
  })
})

describe('after login: user info -> storage and account', () => {
  it('says it is looking while /hpc/user-info is pending', async () => {
    m.userInfo.mockReturnValue(new Promise(() => {}))
    renderHpc()
    login()
    expect(remotePath()).toHaveTextContent('Looking up your folders and accounts…')
    expect(within(input('Storage')).getByRole('option')).toHaveTextContent('Looking…')
    expect(input('Account')).toHaveAttribute('placeholder', 'looking…')
  })

  it('lists the storage places (projects marked) and picks the first; the account defaults to the Slurm default', async () => {
    renderHpc()
    login()
    const storage = await screen.findByRole('combobox', { name: 'Storage' })
    expect(within(storage).getAllByRole('option').map((o) => o.textContent)).toEqual(['home', 'scratch', 'proj_x (project)'])
    expect(within(storage).getAllByRole('option').map((o) => o.title)).toEqual(USER_INFO.storage.map((s) => s.path))
    await waitFor(() => expect(storage).toHaveValue('home'))
    const account = screen.getByRole('combobox', { name: 'Account' })
    expect(account).toHaveValue('acct_b')
    expect(within(account).getAllByRole('option').map((o) => o.textContent)).toEqual(['acct_a', 'acct_b (default)'])
    // The remote folder is the place's path + the subfolder.
    expect(remotePath()).toHaveTextContent('/home/alice/aedt_runs')
    expect(saved()).toMatchObject({ storage: 'home', slurm: { account: 'acct_b' } })
  })

  it('lists the fairshare of each account, marking the highest, so the user can pick one', async () => {
    m.userInfo.mockResolvedValue({ ...USER_INFO, fairshare: { acct_a: 0.7321, acct_b: 0.05 } })
    renderHpc()
    login()
    const account = await screen.findByRole('combobox', { name: 'Account' })
    expect(within(account).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'acct_a · fairshare 0.732 · highest',
      'acct_b (default) · fairshare 0.05',
    ])
    expect(screen.getByText(/the higher it is, the sooner your jobs on that account start/)).toBeInTheDocument()
  })

  it('shows who uses each account now and in the last 7 days, with the fairshare; a row picks the account', async () => {
    m.userInfo.mockResolvedValue({ ...USER_INFO, fairshare: { acct_a: 0.7321, acct_b: 0.05 } })
    m.accountUsage.mockResolvedValue({
      days: 7,
      accounts: {
        acct_a: { now: [], recent: [{ user: 'alice', jobs: 2 }], now_jobs: 0, recent_jobs: 2 },
        acct_b: {
          now: [{ user: 'bob', running: 1, pending: 2 }, { user: 'alice', running: 1, pending: 0 }],
          recent: [1, 2, 3, 4, 5, 6].map((i) => ({ user: `u${i}`, jobs: 7 - i })),
          now_jobs: 4,
          recent_jobs: 21,
        },
      },
    })
    renderHpc()
    login()
    const table = await screen.findByRole('group', { name: 'Who uses your accounts' })
    await waitFor(() => expect(m.accountUsage).toHaveBeenCalledWith(['acct_a', 'acct_b']))
    const rows = await waitFor(() => {
      const r = within(table).getAllByRole('row').slice(1).map((tr) => [...tr.cells].map((c) => c.textContent))
      expect(r[0][3]).not.toBe('looking…')
      return r
    })
    expect(rows).toEqual([
      ['acct_a', '0.732 · highest', 'none', '2 jobs: alice 2 jobs'],
      ['acct_b (default)', '0.05', '4 jobs: bob 1 running, 2 waiting · alice 1 running', '21 jobs: u1 6 jobs · u2 5 jobs · u3 4 jobs · u4 3 jobs · + 2 more'],
    ])
    expect(within(table).getAllByRole('row')[2].cells[3].title).toContain('u6 1 job')
    expect(input('Account')).toHaveValue('acct_b')
    fireEvent.click(within(table).getAllByRole('row')[1])
    expect(input('Account')).toHaveValue('acct_a')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh account use' }))
    await waitFor(() => expect(m.accountUsage).toHaveBeenCalledTimes(2))
  })

  it('says so when the account use cannot be read', async () => {
    m.accountUsage.mockRejectedValue(new Error('502 squeue: not found'))
    renderHpc()
    login()
    expect(await screen.findByText('Could not read who uses the accounts: squeue: not found')).toBeInTheDocument()
  })

  it('shows no fairshare when Slurm gives none', async () => {
    renderHpc()
    login()
    const account = await screen.findByRole('combobox', { name: 'Account' })
    expect(within(account).getAllByRole('option').map((o) => o.textContent)).toEqual(['acct_a', 'acct_b (default)'])
    const table = screen.getByRole('group', { name: 'Who uses your accounts' })
    expect(within(table).getAllByRole('row').slice(1).map((tr) => tr.cells[1].textContent)).toEqual(['-', '-'])
  })

  it('keeps the remembered storage place and account when they still exist', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ storage: 'scratch', slurm: { account: 'acct_a' } }))
    renderHpc()
    login()
    await waitFor(() => expect(input('Storage')).toHaveValue('scratch'))
    expect(input('Account')).toHaveValue('acct_a')
    expect(remotePath()).toHaveTextContent('/scratch/alice/aedt_runs')
  })

  it('drops remembered choices that are gone: first place, default account (or the first when no default)', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ storage: 'old_scratch', slurm: { account: 'expired' } }))
    m.userInfo.mockResolvedValue({ ...USER_INFO, default_account: null })
    renderHpc()
    login()
    await waitFor(() => expect(input('Storage')).toHaveValue('home'))
    expect(input('Account')).toHaveValue('acct_a')
  })

  it('keeps a typed account when the cluster lists no Slurm accounts', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ slurm: { account: 'typed' } }))
    m.userInfo.mockResolvedValue({ ...USER_INFO, accounts: [], default_account: null })
    renderHpc()
    login()
    await waitFor(() => expect(input('Account')).toHaveAttribute('placeholder', 'no Slurm accounts found'))
    expect(input('Account')).toHaveValue('typed')
  })

  it('reports a place that does not exist on the cluster and blocks browsing it', async () => {
    renderHpc()
    login()
    const storage = await screen.findByRole('combobox', { name: 'Storage' })
    fireEvent.change(storage, { target: { value: 'proj_x' } })
    expect(remotePath()).toHaveTextContent('proj_x not found on the cluster (tried /project/proj_x/alice).')
    expect(remotePath()).toHaveClass('bad')
    expect(within(field('Remote folder')).getByRole('button', { name: /Browse/ })).toBeDisabled()
  })

  it('shows why the folders could not be read (status code stripped)', async () => {
    m.userInfo.mockRejectedValue(new Error('502 sacctmgr: command not found'))
    renderHpc()
    login()
    await waitFor(() =>
      expect(remotePath()).toHaveTextContent('Could not read your folders and accounts: sacctmgr: command not found'))
    expect(remotePath()).toHaveClass('bad')
  })

  it('trims slashes around the subfolder; a blank subfolder is the place itself', async () => {
    renderHpc()
    login()
    await waitFor(() => expect(remotePath()).toHaveTextContent('/home/alice/aedt_runs'))
    fireEvent.change(input('Subfolder'), { target: { value: '/runs/chipA/' } })
    expect(remotePath()).toHaveTextContent(/^\/home\/alice\/runs\/chipA$/)
    fireEvent.change(input('Subfolder'), { target: { value: '' } })
    expect(remotePath()).toHaveTextContent(/^\/home\/alice$/)
    expect(input('Subfolder')).toHaveAttribute('placeholder', 'aedt_runs')
  })

  it('without any storage place, the remote folder is typed as a path (remote_base)', async () => {
    m.userInfo.mockResolvedValue({ ...USER_INFO, storage: [] })
    renderHpc()
    login()
    await waitFor(() => expect(screen.queryByLabelText('Storage')).toBeNull())
    const box = within(field('Remote folder')).getByRole('textbox')
    expect(box).toHaveValue('~/aedt_runs')
    fireEvent.change(box, { target: { value: '/work/alice' } })
    expect(saved().remote_base).toBe('/work/alice')
  })
})

describe('RemoteBrowser pick -> subfolder', () => {
  async function openBrowser() {
    renderHpc()
    login()
    await waitFor(() => expect(remotePath()).toHaveTextContent('/home/alice/aedt_runs'))
    fireEvent.click(within(field('Remote folder')).getByRole('button', { name: /Browse/ }))
    return screen.findByRole('dialog', { name: 'Browse the HPC folders' })
  }

  it('opens at the current remote folder inside the storage place', async () => {
    await openBrowser()
    await waitFor(() => expect(m.ls).toHaveBeenCalledWith('/home/alice/aedt_runs'))
  })

  it('keeps the picked folder as the path inside the storage place', async () => {
    m.ls.mockImplementation(() => Promise.resolve({ path: '/home/alice/runs/b', parent: '/home/alice/runs', entries: [] }))
    const dlg = await openBrowser()
    fireEvent.click(await within(dlg).findByRole('button', { name: 'Use this folder' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(input('Subfolder')).toHaveValue('runs/b')
    expect(remotePath()).toHaveTextContent('/home/alice/runs/b')
  })

  it('picking the storage place itself leaves the subfolder blank', async () => {
    m.ls.mockImplementation(() => Promise.resolve({ path: '/home/alice', parent: '/home', entries: [] }))
    const dlg = await openBrowser()
    await waitFor(() => expect(within(dlg).getByRole('button', { name: 'Use this folder' })).toBeEnabled())
    fireEvent.click(within(dlg).getByRole('button', { name: 'Use this folder' }))
    expect(input('Subfolder')).toHaveValue('')
  })

  it('Cancel closes the browser without changing the subfolder', async () => {
    const dlg = await openBrowser()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(input('Subfolder')).toHaveValue('aedt_runs')
  })
})

describe('localStorage persistence (qudes.hpc.settings.v1)', () => {
  it('saves every change, e.g. the time limit and the auto-download toggle', async () => {
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    fireEvent.change(within(field('Time limit')).getByRole('textbox'), { target: { value: '1-00:00:00' } })
    const auto = screen.getByRole('checkbox', { name: /Download the results automatically/ })
    expect(auto).not.toBeChecked() // default off: downloads ask where to save first
    fireEvent.click(auto)
    expect(saved()).toMatchObject({ auto_fetch: true, slurm: { time: '1-00:00:00' } })
  })

  it('the missing keys of saved settings (also inside slurm) come from the defaults', async () => {
    // Stored settings without the storage, subfolder and resource fields.
    localStorage.setItem(STORE_KEY, JSON.stringify({ host: 'h.edu', user: 'bob', remote_base: '~/old', slurm: { cpus: 16 } }))
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    await waitFor(() => expect(saved().subfolder).toBe('aedt_runs'))
    expect(saved()).toMatchObject({
      host: 'h.edu', user: 'bob', remote_base: '~/old', auto_fetch: false, storage: '',
      slurm: { cpus: 16, mem: '32G', time: '04:00:00', setup: '', solve_target: '', nodes: '' },
    })
    expect(input('CPUs per task')).toHaveValue('16')
  })

  it('ignores corrupt saved settings and starts from the defaults', async () => {
    localStorage.setItem(STORE_KEY, '{not json')
    renderHpc()
    await waitFor(() => expect(saved().host).toBe('login.cluster.edu'))
    expect(saved().slurm).toMatchObject({ cpus: 8, mem: '32G' })
  })

  it('never stores the password', async () => {
    renderHpc()
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'topsecret' } })
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    expect(localStorage.getItem(STORE_KEY)).not.toContain('topsecret')
  })
})
