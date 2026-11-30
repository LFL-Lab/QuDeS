// The HPC page logged in to several clusters at once (a CPU cluster and a GPU cluster, say).
//
// - each cluster has its own login, listed with who it is (user@host:port), its Disconnect and Terminal; "Connect to
//   host" opens the login form (on a cluster not logged in to), which closes once its login works
// - logged in to one cluster: the job settings below are that cluster's, with no choice shown
// - logged in to several: "Run on" picks the cluster the settings below are for and a job goes to (remembered); the
//   cluster's own settings and lists are read again when it changes
// - a job's buttons work while its own cluster is logged in, whichever is chosen
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SITE, login, mockHpcApi, pushStatus, renderHpc, saved } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: ({ host }) => <div data-testid="terminal">{host}</div> }))

const OTHER = 'gpu.cluster.example'
const CLUSTERS = [
  { name: 'CPU cluster', host: SITE.host, port: 2222 },
  { name: 'GPU cluster', host: OTHER, port: 22 },
]
const runOn = () => screen.queryByRole('radiogroup', { name: 'Run on' })

let m
beforeEach(() => {
  localStorage.clear()
  vi.spyOn(window, 'confirm').mockReturnValue(true) // (canceling a job asks first)
  m = mockHpcApi({ config: (host) => Promise.resolve({ ...SITE, host: host || SITE.host, clusters: CLUSTERS }) })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function loggedIn(...hosts) {
  renderHpc()
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Host' })).toHaveValue(SITE.host))
  hosts.forEach((h) => login(h))
}

describe('several clusters logged in', () => {
  it('with one login there is nothing to choose', async () => {
    await loggedIn(SITE.host)
    await screen.findByRole('combobox', { name: 'Account' })
    expect(runOn()).toBeNull()
  })

  it('a login is listed with who it is; "Connect to host" opens the form on a cluster not logged in to', async () => {
    await loggedIn(SITE.host)
    const logins = () => within(screen.getByRole('list', { name: 'Logins' })).getAllByRole('listitem')
    expect(logins()).toHaveLength(1)
    expect(logins()[0]).toHaveTextContent(`Connected to CPU cluster (${SITE.host})`)
    expect(logins()[0]).toHaveTextContent(`${SITE.host}:`)
    expect(screen.queryByRole('combobox', { name: 'Host' })).toBeNull() // logged in: the form is closed
    fireEvent.click(screen.getByRole('button', { name: /Connect to host/ }))
    expect(screen.getByRole('combobox', { name: 'Host' })).toHaveValue(OTHER)
    expect(screen.getByRole('button', { name: /^Connect$/ })).toBeInTheDocument()
    login(OTHER) // its login worked: listed too, and the form closes
    expect(logins()).toHaveLength(2)
    expect(screen.queryByRole('combobox', { name: 'Host' })).toBeNull()
    // both logged in: nothing listed is left, so the form asks for a new host
    fireEvent.click(screen.getByRole('button', { name: /Connect to host/ }))
    expect(screen.getByRole('textbox', { name: 'New host' })).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('textbox', { name: 'New host' })).toBeNull()
  })

  it('each login has its own Disconnect and Terminal', async () => {
    await loggedIn(SITE.host, OTHER)
    const list = screen.getByRole('list', { name: 'Logins' })
    fireEvent.click(within(list).getByRole('button', { name: `Terminal on ${OTHER}` }))
    expect(screen.getByTestId('terminal')).toHaveTextContent(OTHER)
    fireEvent.click(within(list).getByRole('button', { name: `Disconnect from ${OTHER}` }))
    await waitFor(() => expect(m.disconnect).toHaveBeenCalledWith(OTHER))
    pushStatus({ state: 'disconnected', host: OTHER })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(screen.queryByTestId('terminal')).toBeNull() // its terminal closes with its login
    expect(within(list).getByRole('status')).toHaveTextContent(`Connected to CPU cluster (${SITE.host})`) // the other stays
  })

  it('"Run on" picks the cluster the settings are for; it is remembered and its settings are read again', async () => {
    await loggedIn(SITE.host, OTHER)
    const group = await waitFor(() => {
      expect(runOn()).not.toBeNull()
      return runOn()
    })
    const [cpu, gpu] = within(group).getAllByRole('radio')
    expect(cpu).toHaveAccessibleName(`CPU cluster (${SITE.host})`)
    expect(cpu).toHaveAttribute('aria-checked', 'true') // the one in the login form
    const before = m.userInfo.mock.calls.length
    fireEvent.click(gpu)
    expect(gpu).toHaveAttribute('aria-checked', 'true')
    expect(saved().run_host).toBe(OTHER)
    await waitFor(() => expect(m.userInfo.mock.calls.length).toBeGreaterThan(before)) // the GPU cluster's accounts and places
    expect(m.config).toHaveBeenLastCalledWith(OTHER) // and its site settings
    pushStatus({ state: 'disconnected', host: OTHER })
    expect(runOn()).toBeNull() // one login left: no choice, it is the one
  })

  it("a job's buttons work while its own cluster is logged in, whichever is chosen", async () => {
    const job = (id, host) => ({ id, name: id, host, user: 'alice', state: 'RUNNING', slurm_id: '7', remote_dir: '/r',
      local_aedt: 'D:/p.aedt', submitted_at: 1 })
    m.jobs.mockResolvedValue([job('on-gpu', OTHER), job('elsewhere', 'gone.edu')])
    await loggedIn(SITE.host, OTHER)
    const rows = await screen.findAllByRole('row')
    const row = (name) => rows.find((r) => within(r).queryByText(name))
    expect(within(row('on-gpu')).getByTitle(/scancel; asks first/)).toBeEnabled()
    expect(within(row('on-gpu')).getByText(`on ${OTHER}`)).toBeInTheDocument()
    expect(within(row('elsewhere')).getByTitle(/scancel; asks first/)).toBeDisabled()
  })
})
