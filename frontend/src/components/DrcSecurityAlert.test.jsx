import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { resetPlatformCaps } from '../hooks/usePlatformCaps.js'
import DrcSecurityAlert from './DrcSecurityAlert.jsx'

// The security warning across every page while the DRC rules are not protected (/api/drc/status `alert`): what is
// exposed and how to fix it; it goes away by itself once they are protected, and cannot be dismissed.

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const ALERT = { state: 'local', alert: true, rulesets: ['acme'], vault: 'D:\\app\\user_data\\drc_vault' }

describe('DrcSecurityAlert', () => {
  it('warns while the rules are not protected and goes away once they are', async () => {
    vi.useFakeTimers()
    const answers = [ALERT, { state: 'running', alert: false }]
    vi.spyOn(api.drc, 'status').mockImplementation(() => Promise.resolve(answers.shift() ?? { state: 'running', alert: false }))
    render(<DrcSecurityAlert />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const alert = screen.getByTestId('drc-security-alert')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveTextContent('Security: the DRC rules are not protected')
    expect(alert).toHaveTextContent('D:\\app\\user_data\\drc_vault')
    expect(alert).toHaveTextContent(/AI agent/)
    expect(alert).toHaveTextContent(/Start DRC service/)
    expect(screen.queryByRole('button')).toBeNull() // nothing to dismiss it with
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(screen.queryByTestId('drc-security-alert')).toBeNull()
  })

  it('says nothing when the rules are protected, absent, or the backend does not answer', async () => {
    for (const answer of [{ state: 'running', alert: false }, { state: 'none', alert: false }, { state: 'local', alert: false }]) {
      vi.spyOn(api.drc, 'status').mockResolvedValue(answer)
      const r = render(<DrcSecurityAlert />)
      await act(async () => {})
      expect(screen.queryByTestId('drc-security-alert')).toBeNull()
      r.unmount()
      vi.restoreAllMocks()
    }
    vi.spyOn(api.drc, 'status').mockRejectedValue(new Error('502'))
    render(<DrcSecurityAlert />)
    await act(async () => {})
    expect(screen.queryByTestId('drc-security-alert')).toBeNull()
  })
})

describe('DrcSecurityAlert off Windows', () => {
  afterEach(() => resetPlatformCaps())

  it('names the Linux account and sudo', async () => {
    resetPlatformCaps()
    vi.spyOn(api, 'platform').mockResolvedValue({ os: 'linux', aedt_supported: true })
    vi.spyOn(api.drc, 'status').mockResolvedValue({ ...ALERT, vault: '/home/me/QuDeS/user_data/drc_vault' })
    render(<DrcSecurityAlert />)
    const alert = await screen.findByTestId('drc-security-alert')
    await waitFor(() => expect(alert).toHaveTextContent('readable by your Linux account'))
    expect(alert).toHaveTextContent('sudo asks for your password once')
    expect(alert).not.toHaveTextContent('Windows')
  })
})
