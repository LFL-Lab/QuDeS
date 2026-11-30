import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import CornerCutoutPanel from './CornerCutoutPanel.jsx'

const CORNER = { width_um: 300, height_um: 150, corner: 'lower-right', reference: ['900/0', '901/0'], base_metal: ['1/0', '1/4', '2/0', '2/4'], note: 'Keep the corner free of base metal' }
const LAYERS = [{ key: '1/0', name: 'M1' }, { key: '2/0', name: 'M2' }, { key: '11/0', name: 'JJ' }, { key: '900/0', name: 'Edge' }]

describe('CornerCutoutPanel', () => {
  it('shows nothing for a foundry without a chip corner', () => {
    const { container } = render(<CornerCutoutPanel corner={undefined} layers={LAYERS} onRun={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('starts on the chip edge, the base metals and the foundry size, and runs the cut-out', () => {
    const onRun = vi.fn()
    render(<CornerCutoutPanel corner={CORNER} layers={LAYERS} onRun={onRun} />)
    expect(screen.getByLabelText('Cut-out width (um)')).toHaveValue(300)
    expect(screen.getByLabelText('Cut-out height (um)')).toHaveValue(150)
    expect(screen.getByRole('checkbox', { name: /1\/0 M1/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /2\/0 M2/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /11\/0 JJ/ })).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Cut out corner' }))
    expect(onRun).toHaveBeenCalledWith({ reference: '900/0', layers: ['1/0', '2/0'], width: 300, height: 150, corner: 'lower-right' })
  })

  it('needs a chip edge layer in the layout', () => {
    render(<CornerCutoutPanel corner={CORNER} layers={[{ key: '1/0', name: 'M1' }]} onRun={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Cut out corner' })).toBeDisabled() // no 900/0 in the layout
  })
})
