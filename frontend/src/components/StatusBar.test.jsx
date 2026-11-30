import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { HPC_SESSIONS_CHANGED } from '../hpc/sessionsEvent.js'
import { resetPlatformCaps } from '../hooks/usePlatformCaps.js'
import StatusBar from './StatusBar.jsx'
import Toaster from './Toaster.jsx'
import { toast } from '../ui/toast.js'

// The status bar (backend, AEDT, clusters) and the toasts.

afterEach(() => {
  vi.restoreAllMocks()
  resetPlatformCaps()
})

function renderBar() {
  return render(
    <MemoryRouter>
      <StatusBar />
    </MemoryRouter>,
  )
}

describe('StatusBar', () => {
  it('shows the backend, AEDT and a logged-in cluster as a link to HPC', async () => {
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true })
    vi.spyOn(api, 'platform').mockResolvedValue({ aedt_supported: true })
    vi.spyOn(api.hpc, 'sessions').mockResolvedValue([{ host: 'cluster', user: 'user', state: 'connected' }])
    renderBar()
    expect(await screen.findByRole('link', { name: 'HPC cluster' })).toHaveAttribute('href', '/hpc')
    expect(screen.getByText('Backend')).toHaveAttribute('title', 'The backend answers')
    expect(screen.getByRole('link', { name: 'HPC cluster' })).toHaveAttribute('title', 'Logged in: user@cluster')
    expect(screen.getByText('AEDT')).toBeInTheDocument()
  })

  it('says when the backend does not answer, AEDT cannot run, and no cluster is logged in', async () => {
    vi.spyOn(api, 'health').mockRejectedValue(new Error('down'))
    vi.spyOn(api, 'platform').mockResolvedValue({ aedt_supported: false, aedt_note: 'AEDT runs on Windows and Linux.' })
    vi.spyOn(api.hpc, 'sessions').mockResolvedValue([])
    renderBar()
    expect(await screen.findByText('Backend unreachable')).toBeInTheDocument()
    expect(await screen.findByText('No AEDT here')).toHaveAttribute('title', 'AEDT runs on Windows and Linux.')
    expect(screen.getByText('HPC not logged in')).toBeInTheDocument()
  })
})

describe('StatusBar login events', () => {
  it('reads the sessions again at once when the HPC page reports a changed login', async () => {
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true })
    vi.spyOn(api, 'platform').mockResolvedValue({ aedt_supported: true })
    const sessions = vi.spyOn(api.hpc, 'sessions').mockResolvedValue([])
    renderBar()
    expect(await screen.findByText('HPC not logged in')).toBeInTheDocument()
    sessions.mockResolvedValue([{ host: 'cluster', user: 'user', state: 'connected' }])
    act(() => {
      window.dispatchEvent(new Event(HPC_SESSIONS_CHANGED))
    })
    expect(await screen.findByRole('link', { name: 'HPC cluster' })).toBeInTheDocument()
  })
})

describe('Toaster', () => {
  it('shows a toast, and dismisses it by its button or after its time', () => {
    vi.useFakeTimers()
    try {
      render(<Toaster />)
      act(() => toast('Results exported'))
      expect(screen.getByText('Results exported')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByText('Results exported')).toBeNull()
      act(() => toast('Saved', { duration: 1000 }))
      expect(screen.getByText('Saved')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(1100))
      expect(screen.queryByText('Saved')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
