import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import CornerCutoutPanel from './CornerCutoutPanel.jsx'

// CornerCutoutPanel (GDS 4 Fab) applies a deck's chip-corner keep-out (e.g. no base metal in one corner of the
// chip): it cuts a width x height rectangle out of the chosen layers at one corner of the bounding
// box of the chip-edge (reference) layer. `corner` is the foundry library's chip_corner
// ({width_um, height_um, corner, reference: [candidate layer keys], base_metal: [layer keys], note}); without it the
// panel is not shown. It starts on the first reference layer the layout has, the foundry size and corner, and the
// base-metal layers the layout has; Run (only with a reference, a layer to cut and a positive size) reports
// onRun({reference, layers, width, height, corner}). CornerCutoutPanel.test.jsx covers the defaults; this file covers
// editing and how the choices survive a changing layer list.

const CORNER = { width_um: 300, height_um: 150, corner: 'lower-right', reference: ['900/0', '901/0'], base_metal: ['1/0', '2/0'], note: 'Keep the corner free of base metal' }
const LAYERS = [{ key: '1/0', name: 'M1' }, { key: '2/0', name: 'M2' }, { key: '11/0' }, { key: '901/0', name: 'Edge' }]

function mount(over = {}) {
  const onRun = vi.fn()
  const props = { corner: CORNER, layers: LAYERS, onRun, busy: false, ...over }
  const r = render(<CornerCutoutPanel {...props} />)
  return { onRun, again: (more) => r.rerender(<CornerCutoutPanel {...props} {...more} />) }
}
const runBtn = () => screen.getByRole('button', { name: 'Cut out corner' })

describe('CornerCutoutPanel editing', () => {
  it('shows the foundry note and picks the first reference layer the layout actually has', () => {
    mount()
    expect(screen.getByText('Keep the corner free of base metal')).toBeInTheDocument()
    expect(screen.getByLabelText('Chip edge layer')).toHaveValue('901/0')
    expect(screen.getByLabelText('Corner')).toHaveValue('lower-right')
    expect([...screen.getByLabelText('Corner').querySelectorAll('option')].map((o) => o.textContent))
      .toEqual(['Pick a corner', 'Upper left', 'Upper right', 'Lower left', 'Lower right'])
  })

  it('runs with an edited size, corner, reference and set of layers', () => {
    const { onRun } = mount()
    fireEvent.change(screen.getByLabelText('Cut-out width (um)'), { target: { value: '250.5' } })
    fireEvent.change(screen.getByLabelText('Cut-out height (um)'), { target: { value: '80' } })
    fireEvent.change(screen.getByLabelText('Corner'), { target: { value: 'lower-left' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /2\/0 M2/ })) // untick
    fireEvent.click(screen.getByRole('checkbox', { name: /11\/0/ })) // tick
    fireEvent.change(screen.getByLabelText('Chip edge layer'), { target: { value: '11/0' } })
    fireEvent.click(runBtn())
    expect(onRun).toHaveBeenCalledWith({ reference: '11/0', layers: ['1/0', '11/0'], width: 250.5, height: 80, corner: 'lower-left' })
  })

  it('needs a positive width and height and at least one layer to cut', () => {
    mount()
    fireEvent.change(screen.getByLabelText('Cut-out width (um)'), { target: { value: '0' } })
    expect(runBtn()).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Cut-out width (um)'), { target: { value: '10' } })
    fireEvent.change(screen.getByLabelText('Cut-out height (um)'), { target: { value: '-1' } })
    expect(runBtn()).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Cut-out height (um)'), { target: { value: '10' } })
    expect(runBtn()).toBeEnabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /1\/0 M1/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /2\/0 M2/ }))
    expect(runBtn()).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Chip edge layer'), { target: { value: '' } })
    expect(runBtn()).toBeDisabled()
  })

  it('is off while the page is busy', () => {
    mount({ busy: true })
    expect(runBtn()).toBeDisabled()
  })

  it('a different foundry corner replaces the sizes of the old one', () => {
    const { again } = mount()
    fireEvent.change(screen.getByLabelText('Cut-out width (um)'), { target: { value: '42' } })
    again({ corner: { ...CORNER, width_um: 200, height_um: 100, corner: 'upper-left' } })
    expect(screen.getByLabelText('Cut-out width (um)')).toHaveValue(200)
    expect(screen.getByLabelText('Cut-out height (um)')).toHaveValue(100)
    expect(screen.getByLabelText('Corner')).toHaveValue('upper-left')
  })

  it('edits survive a new layer list; choices on layers that went away fall back to the foundry defaults', () => {
    const { again } = mount()
    fireEvent.change(screen.getByLabelText('Cut-out width (um)'), { target: { value: '42' } })
    fireEvent.change(screen.getByLabelText('Corner'), { target: { value: 'upper-right' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /11\/0/ }))
    again({ layers: [...LAYERS, { key: '900/0', name: 'Edge' }] })
    expect(screen.getByLabelText('Cut-out width (um)')).toHaveValue(42)
    expect(screen.getByLabelText('Corner')).toHaveValue('upper-right')
    expect(screen.getByLabelText('Chip edge layer')).toHaveValue('901/0') // still there: kept
    expect(screen.getByRole('checkbox', { name: /11\/0/ })).toBeChecked()
    // the chosen edge layer is deleted: back to the first reference present; ticked layers that remain stay ticked
    again({ layers: [{ key: '1/0', name: 'M1' }, { key: '11/0' }, { key: '900/0', name: 'Edge' }] })
    expect(screen.getByLabelText('Chip edge layer')).toHaveValue('900/0')
    expect(screen.getByRole('checkbox', { name: /1\/0 M1/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /11\/0/ })).toBeChecked()
  })

  it('when none of the ticked layers is left, the base metals present are ticked again', () => {
    const { again } = mount()
    fireEvent.click(screen.getByRole('checkbox', { name: /1\/0 M1/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /2\/0 M2/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /11\/0/ })) // only 11/0 ticked now
    again({ layers: [{ key: '1/0', name: 'M1' }, { key: '2/0', name: 'M2' }, { key: '901/0' }] }) // 11/0 deleted
    expect(screen.getByRole('checkbox', { name: /1\/0 M1/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /2\/0 M2/ })).toBeChecked()
  })
})
