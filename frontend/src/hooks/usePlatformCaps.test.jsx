import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import usePlatformCaps, { loadPlatformCaps, resetPlatformCaps } from './usePlatformCaps.js'

// What the backend's OS lets the app do (GET /api/platform): asked once and shared; until it answers, or when it
// fails, everything counts as supported (nothing is hidden by mistake).

function Probe() {
  const caps = usePlatformCaps()
  return <p>{caps.aedt_supported ? 'aedt' : `no aedt: ${caps.aedt_note}`}</p>
}

beforeEach(() => resetPlatformCaps())
afterEach(() => {
  vi.restoreAllMocks()
  resetPlatformCaps()
})

describe('usePlatformCaps', () => {
  it('shows what the backend says, asking only once', async () => {
    const spy = vi.spyOn(api, 'platform').mockResolvedValue({ os: 'macos', aedt_supported: false, aedt_note: 'No AEDT on macOS.' })
    render(<><Probe /><Probe /></>)
    expect(screen.getAllByText('aedt')).toHaveLength(2) // assumed until the answer comes
    await waitFor(() => expect(screen.getAllByText('no aedt: No AEDT on macOS.')).toHaveLength(2))
    await loadPlatformCaps()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('assumes everything works when the backend cannot be asked, and asks again later', async () => {
    const spy = vi.spyOn(api, 'platform').mockRejectedValue(new Error('500 boom'))
    expect((await loadPlatformCaps()).aedt_supported).toBe(true)
    spy.mockResolvedValue({ os: 'linux', aedt_supported: true, palace_via_wsl: false })
    expect((await loadPlatformCaps()).os).toBe('linux')
    expect(spy).toHaveBeenCalledTimes(2)
  })
})
