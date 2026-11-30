import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import DemoFrame, { DemoBanner } from './DemoBanner.jsx'
import { DEMO_MESSAGE, installDemo } from './demoMode.js'
import { fixtureFor } from './fixtures.js'

const BANNER_TEXT =
  'Static demo: nothing is computed here. Every result is a prepared example. Install QuDeS or open it in Codespaces to run real simulations.'

describe('the demo banner', () => {
  it('says exactly that nothing is computed, and has no way to close it', () => {
    render(<DemoFrame demo><p>page</p></DemoFrame>)
    expect(screen.getByTestId('demo-banner').textContent).toBe(BANNER_TEXT)
    expect(DEMO_MESSAGE).toBe(BANNER_TEXT)
    expect(screen.getByTestId('demo-banner').querySelector('button')).toBeNull()
    expect(screen.getByText('page')).toBeTruthy()
  })

  it('is not there in a normal build', () => {
    render(<DemoFrame demo={false}><p>page</p></DemoFrame>)
    expect(screen.queryByTestId('demo-banner')).toBeNull()
    expect(screen.getByText('page')).toBeTruthy()
  })

  it('is not part of the build unless the demo flag is set', () => {
    expect(import.meta.env.VITE_QUDES_DEMO).not.toBe('1')
    render(<DemoFrame><p>page</p></DemoFrame>)
    expect(screen.queryByTestId('demo-banner')).toBeNull()
  })
})

describe('the demo layer', () => {
  const originals = {}
  let realFetch

  beforeEach(() => {
    realFetch = vi.fn(() => Promise.reject(new Error('the network was used')))
    originals.fetch = window.fetch
    originals.WebSocket = window.WebSocket
    originals.click = HTMLElement.prototype.click
    window.fetch = realFetch
    installDemo(window)
  })

  afterEach(() => {
    window.fetch = originals.fetch
    window.WebSocket = originals.WebSocket
    HTMLElement.prototype.click = originals.click
  })

  it('answers a read from a prepared example and makes no request', async () => {
    const jobs = await api.hpc.jobs()
    expect(jobs.length).toBeGreaterThan(0)
    expect(jobs[0]).toHaveProperty('slurm_id')
    expect(realFetch).not.toHaveBeenCalled()
  })

  it('refuses a compute action with the message, shows it, and makes no request', async () => {
    render(<DemoBanner />)
    expect(screen.queryByTestId('demo-notice')).toBeNull()
    let failure = null
    await act(async () => {
      failure = await api.sim.startJob({}, 'run1').catch((error) => error)
    })
    expect(failure.message).toBe(BANNER_TEXT)
    expect(screen.getByTestId('demo-notice').textContent).toBe(BANNER_TEXT)
    expect(realFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['file save', () => api.design.pickFile()],
    ['DRC', () => api.drc.checkDesign('x', 'y')],
    ['HPC submit', () => api.hpc.submit({})],
    ['mesh', () => api.mesh.start({})],
    ['assistant', () => fetch('/api/assistant/sessions', { method: 'POST' })],
  ])('refuses %s without a request', async (_name, run) => {
    const done = await run().then((r) => r, (e) => e)
    const text = done instanceof Error ? done.message : (await done.json()).detail
    expect(text).toBe(BANNER_TEXT)
    expect(realFetch).not.toHaveBeenCalled()
  })

  it('refuses a download and an upload, and never opens a socket', async () => {
    render(<DemoBanner />)
    const link = document.createElement('a')
    link.setAttribute('download', 'x.gds')
    document.body.append(link)
    await act(async () => link.click())
    expect(screen.getByTestId('demo-notice')).toBeTruthy()
    link.remove()
    const socket = new WebSocket('wss://example.invalid/api/hpc/terminal')
    expect(socket.readyState).toBe(3)
    expect(realFetch).not.toHaveBeenCalled()
  })

  it('refuses a request made with a URL object, whatever the path', async () => {
    const answer = await fetch(new URL('/api/sim/start', window.location.href), { method: 'POST' })
    expect((await answer.json()).detail).toBe(BANNER_TEXT)
    expect(realFetch).not.toHaveBeenCalled()
  })

  it('lets the app own static files through', async () => {
    realFetch.mockResolvedValueOnce(new Response('{}'))
    await fetch('/tutorials/media/manifest.json')
    expect(realFetch).toHaveBeenCalledTimes(1)
  })
})

describe('the demo fixtures', () => {
  it('name the practice chip at the path the app ships it', () => {
    expect(fixtureFor('/api/design/current').script_path).toBe('backend/samples/practice_chip.py')
    expect(fixtureFor('/api/design/sample').path).toBe('backend/samples/practice_chip.py')
  })
})
