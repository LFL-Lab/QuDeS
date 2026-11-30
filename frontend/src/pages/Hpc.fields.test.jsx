// The HPC page (pages/Hpc.jsx), the parts the other Hpc*.test.jsx files leave out. Everything is mocked through
// test-utils/hpcPage.jsx: the REST client (api.hpc.*), the login socket and the terminal - nothing connects.
//   - every Slurm field the person edits is kept in localStorage (qudes.hpc.settings.v1): the account (a list once
//     the cluster said which accounts the user has, a free text box before), the solve target (a free text box when
//     the project's setups cannot be read, with the reason as tooltip), the extra #SBATCH lines, and in Palace mode
//     the palace command;
//   - the site defaults (api.hpc.config) and the user's accounts (api.hpc.userInfo) arrive asynchronously; when the
//     page has gone meanwhile they are dropped;
//   - the results download prompt: opening it again while open asks nothing new; a failing folder dialog or a failing
//     download shows the error in the prompt and leaves it open;
//   - the "new frequency sweep" panel under a job closes with its own Cancel button.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { login, mockHpcApi, renderHpc, saved, SITE, USER_INFO } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const job = (over) => ({
  id: 'j1', name: 'chipA', slurm_id: '1001', state: 'COMPLETED', elapsed: '01:02:03', submitted_at: 1700000000,
  local_aedt: 'D:\\chips\\chipA.aedt', user: 'alice', host: 'login.cluster.edu', remote_dir: '/scratch/alice/aedt_runs/chipA_1',
  fetch: null, message: '', ...over,
})
const row = (name) => screen.getByText(name, { selector: 'td' }).closest('tr')
const btn = (name, title) => within(row(name)).getByTitle(title)

let m
beforeEach(() => {
  localStorage.clear()
  m = mockHpcApi()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the Slurm fields are kept as typed', () => {
  it('before login the account is a text box ("listed after you connect")', async () => {
    renderHpc()
    const account = screen.getByRole('textbox', { name: 'Account' })
    expect(account).toHaveAttribute('placeholder', 'listed after you connect')
    fireEvent.change(account, { target: { value: 'my_acct' } })
    await waitFor(() => expect(saved().slurm.account).toBe('my_acct'))
  })

  it('logged in, a user without Slurm accounts types one ("no Slurm accounts found")', async () => {
    m.userInfo.mockResolvedValue({ ...USER_INFO, accounts: [], default_account: null })
    renderHpc()
    login()
    await waitFor(() => expect(m.userInfo).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Account' })).toHaveAttribute('placeholder', 'no Slurm accounts found'))
  })

  it('logged in, the account is picked from the user\'s accounts (the default first) and kept', async () => {
    renderHpc()
    login()
    const account = await screen.findByRole('combobox', { name: 'Account' })
    expect(account).toHaveValue('acct_b')
    expect(within(account).getAllByRole('option').map((o) => o.value)).toEqual(['acct_a', 'acct_b'])
    fireEvent.change(account, { target: { value: 'acct_a' } })
    await waitFor(() => expect(saved().slurm.account).toBe('acct_a'))
  })

  it('a project whose setups cannot be read: the solve target is typed, with the reason as tooltip', async () => {
    m.aedtSetups.mockRejectedValue(new Error('400 chip.aedt is locked by AEDT'))
    renderHpc('/hpc?aedt=D%3A%5Cb%5Cchip.aedt')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Solve' })).toHaveAttribute('title', 'chip.aedt is locked by AEDT'), { timeout: 2000 })
    const solve = screen.getByRole('textbox', { name: 'Solve' })
    expect(solve).toHaveAttribute('placeholder', 'Design:Nominal:Setup1')
    fireEvent.change(solve, { target: { value: 'Q1:Nominal:Setup2' } })
    await waitFor(() => expect(saved().slurm.solve_target).toBe('Q1:Nominal:Setup2'))
  })

  it('the extra #SBATCH lines are kept', async () => {
    renderHpc()
    const extra = document.querySelector('[data-tour="hpc-extra-sbatch"]')
    expect(extra).toHaveAttribute('placeholder', '--exclusive')
    fireEvent.change(extra, { target: { value: '--exclusive\n--constraint=epyc' } })
    await waitFor(() => expect(saved().slurm.extra_sbatch).toBe('--exclusive\n--constraint=epyc'))
  })

  it('in Palace mode the palace command is kept with the Palace settings', async () => {
    renderHpc(`/hpc?palace=${encodeURIComponent('D:\\chips\\chipA_palace')}`)
    fireEvent.change(screen.getByRole('textbox', { name: 'Palace command' }), { target: { value: 'apptainer exec palace.sif palace' } })
    await waitFor(() => expect(saved().palace.palace_cmd).toBe('apptainer exec palace.sif palace'))
  })
})

describe('answers that arrive after the page has gone', () => {
  it('the site defaults are dropped (the host is not filled in)', async () => {
    let answer
    m.config.mockImplementation(() => new Promise((r) => { answer = r }))
    const { unmount } = renderHpc()
    unmount()
    await act(async () => answer(SITE))
    expect(saved().host).not.toBe(SITE.host)
  })

  it('the user\'s accounts are dropped', async () => {
    let answer
    m.userInfo.mockImplementation(() => new Promise((r) => { answer = r }))
    const { unmount } = renderHpc()
    login()
    await waitFor(() => expect(m.userInfo).toHaveBeenCalled())
    unmount()
    await act(async () => answer(USER_INFO))
    expect(saved().slurm.account).not.toBe('acct_b')
  })
})

describe('the results download prompt', () => {
  const TITLE = 'Download the results (asks where first)'
  async function openPrompt() {
    m.jobs.mockResolvedValue([job()])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    await waitFor(() => expect(btn('chipA', TITLE)).toBeEnabled())
    fireEvent.click(btn('chipA', TITLE))
    const prompt = await screen.findByTestId('download-prompt')
    await waitFor(() => expect(within(prompt).getByLabelText('Download folder')).toHaveValue('D:\\chips'))
    return prompt
  }

  it('the download button again while the prompt is open asks nothing new', async () => {
    await openPrompt()
    fireEvent.click(btn('chipA', TITLE))
    expect(m.fetchInfo).toHaveBeenCalledTimes(1)
    expect(screen.getAllByTestId('download-prompt')).toHaveLength(1)
  })

  it('a failing folder dialog shows its error in the prompt; the folder stays', async () => {
    m.pickFolder.mockRejectedValue(new Error('500 No display'))
    const prompt = await openPrompt()
    fireEvent.click(within(prompt).getByRole('button', { name: /Browse/ }))
    expect(await within(prompt).findByText('No display')).toBeInTheDocument()
    expect(within(prompt).getByLabelText('Download folder')).toHaveValue('D:\\chips')
  })

  it('a failing download shows its error in the prompt and keeps it open', async () => {
    m.fetch.mockRejectedValue(new Error('409 A download is already running'))
    const prompt = await openPrompt()
    fireEvent.click(within(prompt).getByRole('button', { name: /Download$/ }))
    expect(await within(prompt).findByText('A download is already running')).toBeInTheDocument()
    expect(screen.getByTestId('download-prompt')).toBeInTheDocument()
    expect(within(prompt).getByRole('button', { name: /Download$/ })).toBeEnabled()
  })
})

describe('the new frequency sweep panel', () => {
  it('its Cancel button closes it without submitting', async () => {
    m.aedtSetups.mockResolvedValue({ designs: [{ name: 'D', setups: [{ name: 'Setup1', type: 'HfssDriven', sweeps: ['Sweep1'] }] }], targets: [] })
    m.jobs.mockResolvedValue([job()])
    renderHpc()
    login()
    await screen.findByText('chipA', { selector: 'td' })
    const open = btn('chipA', 'Solve a different frequency sweep on the cluster (no upload)')
    await waitFor(() => expect(open).toBeEnabled())
    fireEvent.click(open)
    const panel = await screen.findByTestId('resweep-panel')
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('resweep-panel')).toBeNull()
    expect(m.resweep).not.toHaveBeenCalled()
  })
})

describe('clusters and partitions', () => {
  const CLUSTERS = [
    { name: 'Main', host: 'login.cluster.edu', port: 2222 },
    { name: 'Cluster B', host: 'clusterb.cluster.edu', port: 22 },
  ]

  it('the site\'s clusters fill in the host and port, and each cluster\'s own settings are read', async () => {
    m.config.mockImplementation((host) =>
      Promise.resolve(host === 'clusterb.cluster.edu' ? { ...SITE, host, port: 22, partitions: [], clusters: CLUSTERS } : { ...SITE, clusters: CLUSTERS }))
    renderHpc()
    const pick = await screen.findByRole('combobox', { name: 'Host' })
    expect(within(pick).getAllByRole('option').map((o) => o.textContent)).toEqual(
      ['Main (login.cluster.edu)', 'Cluster B (clusterb.cluster.edu)', 'New host…'])
    await waitFor(() => expect(pick).toHaveValue('login.cluster.edu'))
    fireEvent.change(pick, { target: { value: 'clusterb.cluster.edu' } })
    await waitFor(() => expect(saved().host).toBe('clusterb.cluster.edu'))
    expect(saved().port).toBe(22)
    await waitFor(() => expect(m.config).toHaveBeenCalledWith('clusterb.cluster.edu'))
  })

  it('"New host…" opens a box; a host typed there is in the list once logged in to', async () => {
    m.config.mockResolvedValue({ ...SITE, clusters: CLUSTERS })
    renderHpc()
    const pick = await screen.findByRole('combobox', { name: 'Host' })
    await waitFor(() => expect(pick).toHaveValue('login.cluster.edu'))
    expect(screen.queryByRole('textbox', { name: 'New host' })).toBeNull()
    fireEvent.change(pick, { target: { value: '__new__' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'New host' }), { target: { value: 'other.cluster.org' } })
    await waitFor(() => expect(saved().host).toBe('other.cluster.org'))
    login('other.cluster.org')
    await waitFor(() => expect(saved().hosts).toEqual([{ host: 'other.cluster.org', port: 2222 }]))
  })

  it('"New host…" and a cleared box stay empty: the site host fills the box only when nothing was chosen yet', async () => {
    m.config.mockResolvedValue({ ...SITE, clusters: CLUSTERS })
    renderHpc()
    const pick = await screen.findByRole('combobox', { name: 'Host' })
    await waitFor(() => expect(pick).toHaveValue('login.cluster.edu'))
    const calls = m.config.mock.calls.length
    fireEvent.change(pick, { target: { value: '__new__' } })
    await waitFor(() => expect(m.config.mock.calls.length).toBeGreaterThan(calls)) // the site config is read again
    await act(() => Promise.resolve())
    expect(screen.getByRole('textbox', { name: 'New host' })).toHaveValue('')
    expect(saved().host).toBe('')
  })

  it('logged in, the partitions are the cluster\'s - the site list only describes them', async () => {
    m.userInfo.mockResolvedValue({ ...USER_INFO, partitions: ['gpu', 'grp_shared'], default_partition: null })
    renderHpc()
    login()
    const partition = await screen.findByRole('combobox', { name: 'Partition' })
    await waitFor(() => expect(within(partition).getAllByRole('option').map((o) => o.value)).toEqual(['gpu', 'grp_shared']))
    // the remembered "main" is not on this cluster: its first partition (the site default is not there either)
    await waitFor(() => expect(partition).toHaveValue('gpu'))
    const gpu = SITE.partitions.find((q) => q.name === 'gpu')
    expect(gpu).toBeDefined()
    expect(within(partition).getByRole('option', { name: 'gpu' })).toHaveAttribute('title', gpu.purpose)
  })
})
