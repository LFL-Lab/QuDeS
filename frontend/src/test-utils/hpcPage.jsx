// Shared harness for the HPC page tests (src/pages/Hpc*.test.jsx).
//
// How the page talks to the world, and how it is faked here:
// - REST: every call goes through `api.hpc.*` / `api.sim.*` (src/api/client.js).
//   Each is replaced by a vi.spyOn mock; global fetch is stubbed to reject so a
//   forgotten endpoint fails loudly instead of reaching a backend.
// - Login status: HpcLogin opens a WebSocket (/api/hpc/terminal) and the
//   backend pushes {type: 'status', state, host} events on it. FakeSocket
//   records the sockets; `pushStatus()` plays such an event, which is how a
//   test "logs in" (state: 'connected').
// - The terminal (xterm) is not under test here and is replaced by a stub.
import { act, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { vi } from 'vitest'
import { api } from '../api/client.js'
import Hpc from '../pages/Hpc.jsx'

export const STORE_KEY = 'qudes.hpc.settings.v1'

export const SITE = {
  host: 'login.cluster.edu',
  port: 2222,
  default_subfolder: 'aedt_runs',
  default_partition: 'main',
  partitions: [
    { name: 'main', purpose: 'General CPU jobs' },
    { name: 'gpu', purpose: 'GPU nodes' },
    { name: 'bigmem', purpose: 'Up to 1 TB per node' },
  ],
}

export const USER_INFO = {
  accounts: ['acct_a', 'acct_b'],
  default_account: 'acct_b',
  storage: [
    { name: 'home', kind: 'home', path: '/home/alice', exists: true },
    { name: 'scratch', kind: 'scratch', path: '/scratch/alice', exists: true },
    { name: 'proj_x', kind: 'project', path: '/project/proj_x/alice', exists: false },
  ],
}

export let sockets = []
export class FakeSocket {
  static OPEN = 1
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.sent = []
    sockets.push(this)
  }
  send(m) {
    this.sent.push(JSON.parse(m))
  }
  close() {}
}

// Installs the default mocks; override any of them per test via `overrides`
// ({config, userInfo, jobs, aedtSetups, ...} = mockResolvedValue / Impl).
export function mockHpcApi(overrides = {}) {
  sockets = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('real fetch called in a test'))))
  const m = {
    config: vi.spyOn(api.hpc, 'config').mockResolvedValue(SITE),
    userInfo: vi.spyOn(api.hpc, 'userInfo').mockResolvedValue(USER_INFO),
    nodes: vi.spyOn(api.hpc, 'nodes').mockResolvedValue({ nodes: [] }),
    accountUsage: vi.spyOn(api.hpc, 'accountUsage').mockResolvedValue({ days: 7, accounts: {} }),
    queue: vi.spyOn(api.hpc, 'queue').mockImplementation((partition) => Promise.resolve({ partition, ahead: 4, running: 2 })),
    jobs: vi.spyOn(api.hpc, 'jobs').mockResolvedValue([]),
    aedtSetups: vi.spyOn(api.hpc, 'aedtSetups').mockResolvedValue({ targets: [], designs: [] }),
    pickAedt: vi.spyOn(api.hpc, 'pickAedt').mockResolvedValue({ path: null }),
    connect: vi.spyOn(api.hpc, 'connect').mockResolvedValue({ ok: true }),
    disconnect: vi.spyOn(api.hpc, 'disconnect').mockResolvedValue({ ok: true }),
    script: vi.spyOn(api.hpc, 'script').mockResolvedValue({ script: '#!/bin/bash\n#SBATCH --partition=main' }),
    submit: vi.spyOn(api.hpc, 'submit').mockResolvedValue({ id: 'j1' }),
    cancel: vi.spyOn(api.hpc, 'cancel').mockResolvedValue({ ok: true }),
    cancelFetch: vi.spyOn(api.hpc, 'cancelFetch').mockResolvedValue({ ok: true }),
    fetch: vi.spyOn(api.hpc, 'fetch').mockResolvedValue({ ok: true }),
    fetchInfo: vi.spyOn(api.hpc, 'fetchInfo').mockResolvedValue({
      bytes: 3 * 1024 ** 3, remote_path: '/scratch/alice/aedt_runs/chipA_1/chipA.aedtresults',
      default_dir: 'D:\\chips', name: 'chipA',
    }),
    rerun: vi.spyOn(api.hpc, 'rerun').mockResolvedValue({ id: 'n2' }),
    memory: vi.spyOn(api.hpc, 'memory').mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null }),
    resweep: vi.spyOn(api.hpc, 'resweep').mockResolvedValue({ id: 'n1' }),
    pickFolder: vi.spyOn(api.hpc, 'pickFolder').mockResolvedValue({ path: null }),
    log: vi.spyOn(api.hpc, 'log').mockResolvedValue({ log: 'solver output' }),
    forget: vi.spyOn(api.hpc, 'forget').mockResolvedValue(null),
    ls: vi.spyOn(api.hpc, 'ls').mockImplementation((path) =>
      Promise.resolve({ path, parent: path.slice(0, path.lastIndexOf('/')) || '/', truncated: false, entries: [] }),
    ),
    currentJob: vi.spyOn(api.sim, 'currentJob').mockResolvedValue(null),
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (typeof v === 'function') m[k].mockImplementation(v)
    else m[k].mockResolvedValue(v)
  }
  return m
}

export function renderHpc(url = '/hpc') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Hpc />
    </MemoryRouter>,
  )
}

// Plays a login status event from the backend on the login socket.
export function pushStatus(status) {
  // (a status of the site's host unless it names another: the backend's always names its host)
  act(() => sockets[0].onmessage({ data: JSON.stringify({ type: 'status', host: SITE.host, ...status }) }))
}

export const login = (host = SITE.host) => pushStatus({ state: 'connected', host })

export const saved = () => JSON.parse(localStorage.getItem(STORE_KEY))
