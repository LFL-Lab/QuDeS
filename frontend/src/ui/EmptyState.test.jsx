import { render, screen } from '@testing-library/react'
import { ChartLine } from 'lucide-react'
import { describe, expect, it } from 'vitest'
import EmptyState from './EmptyState.jsx'

// EmptyState: an icon, what is missing, what to do about it, and the buttons that do it.
describe('EmptyState', () => {
  it('shows the title, the text and the actions', () => {
    const { container } = render(
      <EmptyState icon={ChartLine} title="Nothing here yet" actions={<button type="button">Do it</button>}>
        Open a file to begin.
      </EmptyState>,
    )
    expect(screen.getByText('Nothing here yet')).toBeInTheDocument()
    expect(screen.getByText('Open a file to begin.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Do it' })).toBeInTheDocument()
    expect(container.querySelector('.empty-state-icon svg')).not.toBeNull()
  })

  it('leaves out the icon, the text and the actions when they are not given', () => {
    const { container } = render(<EmptyState title="Empty" className="extra" />)
    expect(container.querySelector('.empty-state')).toHaveClass('extra')
    expect(container.querySelector('.empty-state-icon')).toBeNull()
    expect(container.querySelector('.empty-state-text')).toBeNull()
    expect(container.querySelector('.empty-state-actions')).toBeNull()
  })
})
