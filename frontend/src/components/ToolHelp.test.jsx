import { fireEvent, render, screen, within } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import ToolHelp from './ToolHelp.jsx'
import { TOOL_HELP } from './toolHelp.js'

// ToolHelp: the "?" popover under the design viewer's toolbar (components/ToolHelp.jsx; its wording is in toolHelp.js).
//
// It lists every viewer tool in toolbar order - icon, name, keyboard shortcut (when it has one) and a plain explanation;
// the three port kinds (lumped line, lumped edge, wave) are indented under "Port". It takes the focus when it opens.
// It closes with its X button, or with a pointer-down anywhere outside it - except on the "?" button (anchorRef), which
// toggles it itself, and on the tutorial tour's card (.tour-layer), whose Next / Back explain this very popover.
// (Esc is handled by the viewer's keyboard handler, not here.)

function Harness({ onClose }) {
  const anchor = useRef(null)
  return (
    <div>
      <button ref={anchor} type="button">
        ?
      </button>
      <div className="tour-layer">
        <button type="button">Next</button>
      </div>
      <p>elsewhere</p>
      <ToolHelp onClose={onClose} anchorRef={anchor} />
    </div>
  )
}

describe('ToolHelp', () => {
  it('lists every tool in toolbar order with its name, key and explanation', () => {
    render(<ToolHelp onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Tool help' })
    const items = dialog.querySelectorAll('.tool-help-item')
    expect([...items].map((s) => s.dataset.testid)).toEqual(TOOL_HELP.map((t) => `tool-help-${t.id}`))
    const measure = screen.getByTestId('tool-help-measure')
    expect(within(measure).getByRole('heading')).toHaveTextContent('MeasureM')
    expect(within(measure).getByText('M').tagName).toBe('KBD')
    expect(measure).toHaveTextContent(TOOL_HELP.find((t) => t.id === 'measure').text)
    expect(measure.querySelector('svg')).not.toBeNull() // its icon
  })

  it('a tool with no shortcut shows no key', () => {
    render(<ToolHelp onClose={() => {}} />)
    expect(screen.getByTestId('tool-help-fine-mesh').querySelector('kbd')).toBeNull()
  })

  it('indents the three port kinds under Port', () => {
    render(<ToolHelp onClose={() => {}} />)
    for (const id of ['lumped-line', 'lumped-edge', 'wave']) expect(screen.getByTestId(`tool-help-${id}`)).toHaveClass('sub')
    expect(screen.getByTestId('tool-help-port')).not.toHaveClass('sub')
  })

  it('takes the focus when it opens', () => {
    render(<ToolHelp onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Tool help' })).toHaveFocus()
  })

  it('closes with its X button', () => {
    const onClose = vi.fn()
    render(<ToolHelp onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close tool help' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('closes on a pointer-down outside, but not inside, on the "?" button or on the tour card', () => {
    const onClose = vi.fn()
    render(<Harness onClose={onClose} />)
    fireEvent.pointerDown(screen.getByTestId('tool-help-measure'))
    fireEvent.pointerDown(screen.getByRole('button', { name: '?' }))
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Next' }))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.pointerDown(screen.getByText('elsewhere'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('stops listening once it is closed', () => {
    const onClose = vi.fn()
    const { unmount } = render(<ToolHelp onClose={onClose} />)
    unmount()
    fireEvent.pointerDown(document.body)
    expect(onClose).not.toHaveBeenCalled()
  })
})
