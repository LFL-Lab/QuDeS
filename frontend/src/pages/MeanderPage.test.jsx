import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./MeanderChenPage.jsx', () => ({ default: () => <p>by hand form</p> }))
vi.mock('../components/MeanderFromDesign.jsx', () => ({ default: () => <p>from the design</p> }))

import MeanderPage from './MeanderPage.jsx'

// Modules > Meander resonator has two modes; the design one is first, and the choice is remembered.
describe('MeanderPage', () => {
  beforeEach(() => localStorage.clear())

  it('opens on From the design and switches to By hand', () => {
    render(<MeanderPage />)
    expect(screen.getByText('from the design')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'From the design' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: 'By hand' }))
    expect(screen.getByText('by hand form')).toBeInTheDocument()
  })

  it('remembers the mode', () => {
    const { unmount } = render(<MeanderPage />)
    fireEvent.click(screen.getByRole('tab', { name: 'By hand' }))
    unmount()
    render(<MeanderPage />)
    expect(screen.getByText('by hand form')).toBeInTheDocument()
  })
})
