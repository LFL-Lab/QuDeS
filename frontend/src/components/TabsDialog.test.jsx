import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import TabsDialog from './TabsDialog.jsx'

// Browser tabs: the dialog says whether this tab is connected or separate, separates it (from a copy or empty) and
// connects it to the shared work or to separate work kept earlier.

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload: vi.fn() } })
})
afterEach(() => vi.restoreAllMocks())

describe('Browser tabs', () => {
  it('a connected tab can be kept separate, starting from a copy of its work', () => {
    localStorage.setItem('qudes.layout.doc.v1', '{"tool":"metal"}')
    render(<TabsDialog onClose={() => {}} />)
    expect(screen.getByRole('region', { name: 'This tab' })).toHaveTextContent('This tab is connected')
    fireEvent.click(screen.getByRole('button', { name: /Separate this tab/ }))
    expect(window.location.reload).toHaveBeenCalled()
    const ws = sessionStorage.getItem('qudes.tab.workspace')
    expect(ws).toMatch(/^w/)
    expect(localStorage.getItem(`qudes.ws.${ws}/qudes.layout.doc.v1`)).toBe('{"tool":"metal"}')
  })

  it('lists the shared work and separate work kept earlier, to connect to or delete', () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wold: { name: 'Old trial', created: 1 } }))
    localStorage.setItem('qudes.ws.wold/qudes.layout.doc.v1', '{}')
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TabsDialog onClose={() => {}} />)
    const list = screen.getByRole('region', { name: 'Connect this tab' })
    expect(within(list).getByText('Shared')).toBeInTheDocument()
    expect(within(list).getByText('Old trial')).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Delete Old trial' }))
    expect(localStorage.getItem('qudes.ws.wold/qudes.layout.doc.v1')).toBeNull()
  })

  it('drops deleted separate work from the list right away', () => {
    localStorage.setItem('qudes.workspaces', JSON.stringify({ wold: { name: 'Old trial', created: 1 } }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TabsDialog onClose={() => {}} />)
    const list = screen.getByRole('region', { name: 'Connect this tab' })
    fireEvent.click(within(list).getByRole('button', { name: 'Delete Old trial' }))
    expect(within(list).queryByText('Old trial')).toBeNull()
    expect(within(list).getByText('Shared')).toBeInTheDocument()
  })
})
