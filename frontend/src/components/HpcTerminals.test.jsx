// The HPC terminals of one login as tabs (HpcTerminals.jsx):
// - "Shell 1" is the login's own shell; + opens another shell on the same login and shows it
// - each tab is its own terminal (its own socket: ?shell=<id>), every tab stays mounted, only the chosen one shows
// - the tabs the login's status lists (`shells`) come back after a reload; closing a tab closes its shell on the backend
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import HpcTerminals from './HpcTerminals.jsx'

vi.mock('./HpcTerminal.jsx', () => ({
  default: ({ host, shell }) => <div data-testid="terminal">{`${host}|${shell || 'main'}`}</div>,
}))

let closeShell
beforeEach(() => {
  closeShell = vi.spyOn(api.hpc, 'closeShell').mockResolvedValue({})
})
afterEach(() => vi.restoreAllMocks())

const tabs = () => within(screen.getByRole('tablist')).getAllByRole('tab')
const visible = () => screen.getAllByRole('tabpanel').filter((p) => !p.hidden).map((p) => p.textContent)

describe('HpcTerminals', () => {
  it('starts with the login\'s shell; + opens another tab with its own shell and shows it', () => {
    render(<HpcTerminals host="cpu.cluster.example" />)
    expect(tabs().map((t) => t.textContent)).toEqual(['Shell 1'])
    expect(visible()).toEqual(['cpu.cluster.example|main'])
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }))
    expect(tabs().map((t) => t.textContent)).toEqual(['Shell 1', 'Shell 2', 'Shell 3'])
    expect(tabs()[2]).toHaveAttribute('aria-selected', 'true')
    const ids = screen.getAllByTestId('terminal').map((t) => t.textContent.split('|')[1])
    expect(new Set(ids).size).toBe(3) // three shells, all kept mounted
    expect(visible()).toEqual([`cpu.cluster.example|${ids[2]}`])
    fireEvent.click(tabs()[0])
    expect(visible()).toEqual(['cpu.cluster.example|main'])
  })

  it('the tabs the login lists come back; closing one closes its shell on that host and shows the one before', () => {
    render(<HpcTerminals host="gpu.cluster.example" shells={['ta', 'tb']} />)
    expect(tabs().map((t) => t.textContent)).toEqual(['Shell 1', 'Shell 2', 'Shell 3'])
    expect(screen.queryByRole('button', { name: 'Close shell 1' })).toBeNull() // the login's own shell stays
    fireEvent.click(tabs()[2])
    fireEvent.click(screen.getByRole('button', { name: 'Close shell 3' }))
    expect(closeShell).toHaveBeenCalledWith('gpu.cluster.example', 'tb')
    expect(tabs().map((t) => t.textContent)).toEqual(['Shell 1', 'Shell 2'])
    expect(visible()).toEqual(['gpu.cluster.example|ta'])
  })
})
