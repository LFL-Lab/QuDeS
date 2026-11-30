import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import PortsPanel from './PortsPanel.jsx'

// PortsPanel (Model tab, driven modal) is controlled: every edit is
// onChange(newPortsArray); drawing a wave port's integration line is
// onDrawLine(portId) (the viewer does the drawing, lineFor says which port is
// being drawn). Three kinds: lumped from a drawn line ('line'), lumped from a
// metal edge ('edge'), and wave ports. These tests add to PortsPanel.test.jsx.

const LINE = { id: 'l1', name: 'P1', kind: 'lumped', method: 'line', width_um: 10, impedance_ohm: 50,
  renormalize: true, deembed: false }
const EDGE = { id: 'e1', name: 'P2', kind: 'lumped', method: 'edge', length_um: 20, impedance_ohm: 50,
  renormalize: false, deembed: false }
// A wave port with an automatic line 6 um long (coordinates in mm).
const WAVE = { id: 'w1', name: 'P3', kind: 'wave', width_um: 176, height_um: 176, impedance_ohm: 50,
  renormalize: true, deembed: true, deembed_um: 0, line: [[-0.5, 0.005], [-0.5, 0.011]], line_user: null }

function renderPanel(ports, props = {}) {
  const onChange = vi.fn()
  const onHighlight = vi.fn()
  const onDrawLine = vi.fn()
  const onSelect = vi.fn()
  const utils = render(<PortsPanel ports={ports} onChange={onChange} onHighlight={onHighlight} onDrawLine={onDrawLine}
    onSelect={onSelect} {...props} />)
  return { onChange, onHighlight, onDrawLine, onSelect, ...utils }
}
const commit = (el, value) => {
  fireEvent.change(el, { target: { value } })
  fireEvent.blur(el)
}
const rowOf = (name) => screen.getByDisplayValue(name).closest('tr')

describe('PortsPanel: hint, empty and busy states', () => {
  it('the hint follows the Port sub-tool', () => {
    const { rerender } = renderPanel([])
    expect(screen.getByText(/Use the Port tool \(P\)/)).toBeInTheDocument()
    const hints = {
      'lumped-line': /Click the two ends of the port line/,
      'lumped-edge': /Click a metal edge/,
      wave: /Click a CPW end/,
      'wave-line': /Click the two ends of the integration line, in the x-y plane/,
    }
    for (const [tool, text] of Object.entries(hints)) {
      rerender(<PortsPanel ports={[]} onChange={() => {}} onHighlight={() => {}} tool={tool} />)
      expect(screen.getByText(text)).toBeInTheDocument()
    }
  })

  it('no ports: no table; the wave-port box note only when there is a wave port', () => {
    const { rerender } = renderPanel([])
    expect(screen.queryByRole('table')).toBeNull()
    rerender(<PortsPanel ports={[LINE]} onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.queryByText(/Wave ports sit on the vacuum box/)).toBeNull()
    rerender(<PortsPanel ports={[LINE, WAVE]} onChange={() => {}} onHighlight={() => {}} />)
    expect(screen.getByText(/Wave ports sit on the vacuum box/)).toBeInTheDocument()
  })

  it('shows a panel-level error', () => {
    renderPanel([LINE], { error: 'Ports could not be saved' })
    expect(screen.getByText('Ports could not be saved')).toHaveClass('shape-error')
  })

  it('busy: a spinner and every control disabled', () => {
    const { container } = renderPanel([LINE, WAVE], { busy: true })
    expect(container.querySelector('.spin')).not.toBeNull()
    for (const el of screen.getAllByRole('checkbox')) expect(el).toBeDisabled()
    for (const el of screen.getAllByRole('button')) expect(el).toBeDisabled()
    for (const el of screen.getAllByRole('textbox')) expect(el).toBeDisabled()
    for (const el of screen.getAllByRole('spinbutton')) expect(el).toBeDisabled()
  })
})

describe('PortsPanel: kinds and size fields', () => {
  it('lumped from a drawn line: "lumped · drawn" with a Width', () => {
    const { onChange } = renderPanel([LINE])
    const row = rowOf('P1')
    expect(within(row).getByText('lumped · drawn')).toBeInTheDocument()
    expect(within(row).getByLabelText('P1 width')).toHaveValue(10)
    expect(within(row).queryByLabelText('P1 length')).toBeNull()
    commit(within(row).getByLabelText('P1 width'), '12')
    expect(onChange.mock.calls[0][0][0]).toMatchObject({ width_um: 12 })
  })

  it('lumped from an edge: "lumped · from edge" with a Length', () => {
    renderPanel([EDGE])
    expect(screen.getByText('lumped · from edge')).toBeInTheDocument()
    expect(screen.getByLabelText('P2 length')).toHaveValue(20)
    expect(screen.queryByLabelText('P2 width')).toBeNull()
  })

  it('wave: Width and Height', () => {
    const { onChange } = renderPanel([WAVE])
    expect(screen.getByLabelText('P3 width')).toHaveValue(176)
    commit(screen.getByLabelText('P3 height'), '200')
    expect(onChange.mock.calls[0][0][0]).toMatchObject({ height_um: 200 })
  })

  it('lumped ports have no de-embed distance; they have an integration line (auto, Draw, Flip)', () => {
    renderPanel([LINE])
    const row = rowOf('P1')
    expect(within(row).queryByLabelText('P1 de-embed distance')).toBeNull()
    expect(within(row).getByRole('button', { name: /Draw/ })).toBeInTheDocument()
    expect(within(row).getByText('auto (body -> ground)')).toBeInTheDocument()
    expect(within(row).queryByText('-')).toBeNull()
  })

  it('sizes must be positive numbers; zero, negative, empty or unchanged values revert', () => {
    const { onChange } = renderPanel([LINE])
    const width = screen.getByLabelText('P1 width')
    for (const v of ['0', '-3', '', '10']) {
      commit(width, v)
      expect(width).toHaveValue(10)
    }
    expect(onChange).not.toHaveBeenCalled()
  })

  it('Enter commits a field', () => {
    const { onChange } = renderPanel([LINE])
    const width = screen.getByLabelText('P1 width')
    width.focus()
    fireEvent.change(width, { target: { value: '7' } })
    fireEvent.keyDown(width, { key: 'Enter' })
    expect(onChange.mock.calls[0][0][0].width_um).toBe(7)
  })

  it('renames a port (trimmed); empty or unchanged names revert', () => {
    const { onChange } = renderPanel([LINE])
    const name = screen.getByLabelText('Port name')
    commit(name, '  ')
    expect(name).toHaveValue('P1')
    commit(name, ' P1 ')
    expect(onChange).not.toHaveBeenCalled()
    commit(name, ' feed ')
    expect(onChange.mock.calls[0][0][0].name).toBe('feed')
  })

  it('an edit changes only its own port', () => {
    const { onChange } = renderPanel([LINE, EDGE])
    commit(screen.getByLabelText('P2 length'), '30')
    const [ports] = onChange.mock.calls[0]
    expect(ports[0]).toBe(LINE)
    expect(ports[1]).toEqual({ ...EDGE, length_um: 30 })
  })
})

describe('PortsPanel: renormalize and de-embed', () => {
  it('renormalize off disables the impedance; ticking it is sent', () => {
    const { onChange } = renderPanel([EDGE])
    expect(screen.getByLabelText('P2 impedance')).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Renormalize P2' }))
    expect(onChange.mock.calls[0][0][0].renormalize).toBe(true)
  })

  it('the impedance must be positive', () => {
    const { onChange } = renderPanel([LINE])
    commit(screen.getByLabelText('P1 impedance'), '0')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('wave de-embed distance: disabled while de-embed is off, may be negative, defaults to 0', () => {
    const { deembed_um: _d, ...noDist } = WAVE
    const { onChange, rerender } = renderPanel([{ ...noDist, deembed: false }])
    const d = screen.getByLabelText('P3 de-embed distance')
    expect(d).toHaveValue(0)
    expect(d).toBeDisabled()
    rerender(<PortsPanel ports={[{ ...noDist, deembed: true }]} onChange={onChange} onHighlight={() => {}} />)
    commit(screen.getByLabelText('P3 de-embed distance'), '-15')
    expect(onChange.mock.calls[0][0][0].deembed_um).toBe(-15)
  })
})

describe('PortsPanel: wave port integration line', () => {
  it('automatic line: "auto (right gap)", Draw asks the viewer to draw it, no reset link', () => {
    const { onDrawLine } = renderPanel([WAVE])
    expect(screen.getByText('auto (right gap)')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'auto' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Draw/ }))
    expect(onDrawLine).toHaveBeenCalledWith('w1')
  })

  it('no CPW found (no line): "none"', () => {
    renderPanel([{ ...WAVE, line: null }])
    expect(screen.getByText('none')).toHaveAttribute('title', 'No CPW found under the port - draw the line')
  })

  it('while drawing: the button reads "Drawing…" and is pressed', () => {
    renderPanel([WAVE], { lineFor: 'w1' })
    const btn = screen.getByRole('button', { name: /Drawing…/ })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    expect(btn).toHaveClass('active')
    expect(btn).toHaveAttribute('title', 'Stop drawing (Esc)')
  })

  it('another port being drawn does not press this one', () => {
    renderPanel([WAVE], { lineFor: 'other' })
    expect(screen.getByRole('button', { name: /Draw/ })).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('PortsPanel: highlight, pin, errors, delete', () => {
  it('hovering a row highlights its port in the viewer', () => {
    const { onHighlight } = renderPanel([LINE])
    const row = rowOf('P1')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('l1')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
  })

  it('a hovered port (highlight) wins over the pinned one (selected)', () => {
    renderPanel([LINE, EDGE], { highlight: 'e1', selected: 'l1' })
    expect(rowOf('P1')).toHaveClass('selected')
    expect(rowOf('P1')).not.toHaveClass('highlight')
    expect(rowOf('P2')).toHaveClass('highlight')
  })

  it('clicks on size labels, checkboxes and buttons in the row do not pin it', () => {
    const { onSelect } = renderPanel([WAVE])
    fireEvent.click(screen.getByText('Width')) // a label
    fireEvent.click(screen.getByRole('button', { name: /Draw/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Renormalize P3' }))
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('wave')) // the plain Type cell
    expect(onSelect).toHaveBeenCalledWith('w1')
  })

  it('pinning another port while one is pinned switches to it', () => {
    const { onSelect } = renderPanel([LINE, EDGE], { selected: 'l1' })
    fireEvent.click(screen.getByText('lumped · from edge'))
    expect(onSelect).toHaveBeenCalledWith('e1')
  })

  it('a port with an error gets a red row plus a message row under it', () => {
    renderPanel([{ ...LINE, error: 'The line does not touch ground.' }, EDGE])
    expect(rowOf('P1')).toHaveClass('port-bad')
    expect(rowOf('P2')).not.toHaveClass('port-bad')
    const msg = screen.getByText(/P1: The line does not touch ground\./)
    expect(msg.closest('tr')).toHaveClass('port-error-row')
    expect(msg.closest('td')).toHaveAttribute('colspan', '7')
  })

  it('deleting a port keeps the others in order', () => {
    const { onChange } = renderPanel([LINE, EDGE, WAVE])
    fireEvent.click(screen.getByRole('button', { name: 'Delete P2' }))
    expect(onChange).toHaveBeenCalledWith([LINE, WAVE])
  })
})

describe('PortsPanel: lumped port integration line', () => {
  // Default: from the body toward the ground; Draw draws one; Flip reverses the default; auto goes back.
  it.each([['line', LINE], ['edge', EDGE]])('%s port: "auto (body -> ground)"; Draw asks the viewer; no auto link', (_m, port) => {
    const { onDrawLine } = renderPanel([port])
    expect(screen.getByText('auto (body -> ground)')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'auto' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Draw/ }))
    expect(onDrawLine).toHaveBeenCalledWith(port.id)
  })

  it('while drawing: "Drawing…", pressed; another port being drawn does not press this one', () => {
    const { rerender } = renderPanel([LINE], { lineFor: 'l1' })
    const btn = screen.getByRole('button', { name: /Drawing…/ })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    rerender(<PortsPanel ports={[LINE]} onChange={() => {}} onHighlight={() => {}} lineFor="other" />)
    expect(screen.getByRole('button', { name: /Draw/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('Flip toggles line_flip of that port only', () => {
    const { onChange } = renderPanel([LINE, EDGE])
    const flip = screen.getByRole('button', { name: 'Flip the integration line of P1' })
    expect(flip).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(flip)
    expect(onChange.mock.calls[0][0]).toEqual([{ ...LINE, line_flip: true }, EDGE])
  })

  it('a flipped port shows Flip pressed and clicking it flips back', () => {
    const { onChange } = renderPanel([{ ...LINE, line_flip: true }])
    const flip = screen.getByRole('button', { name: 'Flip the integration line of P1' })
    expect(flip).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(flip)
    expect(onChange.mock.calls[0][0][0].line_flip).toBe(false)
  })

  it('a drawn line: "drawn", an "auto" link that clears line_user, and no Flip (the line is as drawn)', () => {
    const drawn = { ...LINE, line_user: [[0, 0], [1, 0]] }
    const { onChange } = renderPanel([drawn])
    expect(screen.getByText('drawn')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Flip/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'auto' }))
    expect(onChange.mock.calls[0][0][0].line_user).toBeNull()
  })

  it('wave ports have no Flip button', () => {
    renderPanel([WAVE])
    expect(screen.queryByRole('button', { name: /Flip/ })).toBeNull()
  })
})
