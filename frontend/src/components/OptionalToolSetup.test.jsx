import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api } from '../api/client.js'
import OptionalToolSetup from './OptionalToolSetup.jsx'

// The offer to set up an optional tool where it is first needed (backend/services/optional_tools.py).
const tools = (state) => [
  { id: 'mesh-env', label: 'mesh environment (Meshwell, Gmsh)', for: "the Simulate page's Mesh subtab", size: 'about 1.3 GB', state },
  { id: 'josephson', label: 'JosephsonCircuits.jl', for: 'harmonic balance', size: 'Julia', state: 'missing' },
]
const idle = { tool: null, state: 'idle', error: null, log: [] }

afterEach(() => vi.restoreAllMocks())

describe('OptionalToolSetup', () => {
  it('shows nothing once the tool is set up, or when the backend cannot say', async () => {
    const answers = [
      () => Promise.resolve({ tools: tools('ready'), job: idle }),
      () => Promise.reject(new Error('404')),
      () => Promise.resolve({ ok: false, error: 'no port' }), // not the tools' answer at all
    ]
    for (const answer of answers) {
      const status = vi.spyOn(api.optionalTools, 'status').mockImplementation(answer)
      const { unmount } = render(<OptionalToolSetup tool="mesh-env" />)
      await waitFor(() => expect(status).toHaveBeenCalled())
      expect(screen.queryByTestId('optional-tool-mesh-env')).toBeNull()
      unmount()
      status.mockRestore()
    }
  })

  it('sets the tool up, shows its progress and says when it is ready', async () => {
    const running = { tool: 'mesh-env', state: 'running', error: null, log: ['Setting up the mesh environment ...'] }
    const status = vi
      .spyOn(api.optionalTools, 'status')
      .mockResolvedValueOnce({ tools: tools('missing'), job: idle })
      .mockResolvedValueOnce({ tools: tools('missing'), job: running })
      .mockResolvedValue({ tools: tools('ready'), job: { ...running, state: 'done' } })
    const setup = vi.spyOn(api.optionalTools, 'setup').mockResolvedValue({ tools: tools('missing'), job: running })
    const onReady = vi.fn()
    render(<OptionalToolSetup tool="mesh-env" onReady={onReady} />)
    expect(await screen.findByText(/is not set up on this computer.*Mesh subtab \(about 1\.3 GB\)/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Set up the mesh environment/ }))
    expect(setup).toHaveBeenCalledWith('mesh-env')
    expect(await screen.findByRole('status')).toHaveTextContent('Setting up the mesh environment (Meshwell, Gmsh)')
    expect(screen.getByText('Setting up the mesh environment ...')).toBeInTheDocument()
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1), { timeout: 5000 })
    expect(status.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('shows why a setup failed, and waits while another tool is set up', async () => {
    vi.spyOn(api.optionalTools, 'status').mockResolvedValue({
      tools: tools('outdated'),
      job: { tool: 'mesh-env', state: 'error', error: 'mesh environment: uv sync failed', log: [] },
    })
    const { unmount } = render(<OptionalToolSetup tool="mesh-env" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('uv sync failed')
    expect(screen.getByRole('button', { name: /Update the mesh environment/ })).toBeEnabled()
    unmount()
    vi.restoreAllMocks()

    vi.spyOn(api.optionalTools, 'status').mockResolvedValue({
      tools: tools('missing'),
      job: { tool: 'josephson', state: 'running', error: null, log: [] },
    })
    render(<OptionalToolSetup tool="mesh-env" />)
    expect(await screen.findByText(/JosephsonCircuits\.jl is being set up/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Set up the mesh environment/ })).toBeDisabled()
  })
})
