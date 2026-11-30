import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import StackView3D from './StackView3D.jsx'

// jsdom has no WebGL, so the scene itself says it is unavailable; the toolbar and the choices are what is tested here
// (the geometry is in utils/stackGeometry.test.js, the dragging in the browser).
const design = {
  chips: [
    { name: 'a', label: 'Carrier', size: [5, 3], offset: [0, 0], flipped: false, material: 'silicon', z_bottom: -0.5, z_top: 0, z_face: 0 },
    { name: 'b', label: 'Flip chip', size: [4, 2], offset: [0, 0], flipped: true, material: 'silicon', z_bottom: 0.012, z_top: 0.512, z_face: 0.012 },
  ],
  shapes: [],
  ground: [],
  fixtures: [],
}

describe('the 3D view of a stack', () => {
  afterEach(cleanup)

  it('sets the gaps between the chips, even before anything is built', () => {
    const doc = { stack: [{ id: 'chip1', name: 'Carrier', gap: 0 }, { id: 'chip2', name: 'Flip chip', gap: 0.012 }] }
    let stored = null
    render(<StackView3D design={null} doc={doc} setDoc={(d) => { stored = d }} />)
    const box = screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' })
    expect(box).toHaveValue('12')
    expect(box).not.toHaveAttribute('aria-invalid')
    fireEvent.change(box, { target: { value: '15' } })
    expect(stored.stack[1].gap).toBeCloseTo(0.015, 6)
  })

  it('a gap not set yet is an empty box marked as one to set (there is no built-in one)', () => {
    const doc = { stack: [{ id: 'chip1', name: 'Carrier', gap: 0 }, { id: 'chip2', name: 'Flip chip', gap: null }] }
    render(<StackView3D design={null} doc={doc} setDoc={() => {}} />)
    const box = screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' })
    expect(box).toHaveValue('')
    expect(box).toHaveAttribute('aria-invalid', 'true')
  })

  it('says what it needs while there is nothing to show', () => {
    render(<StackView3D design={null} />)
    expect(screen.getByText(/Nothing to show yet/)).toBeInTheDocument()
  })

  it('has the views, the stretch, the opacity and a switch for every chip, the top one first', () => {
    render(<StackView3D design={design} />)
    expect(screen.getByTestId('stack-scene')).toHaveAttribute('data-webgl', 'unavailable')
    const views = screen.getByRole('group', { name: 'View from' })
    for (const name of ['Isometric', 'Top', 'Bottom', 'Front', 'Back', 'Left', 'Right']) expect(views).toContainElement(screen.getByRole('button', { name }))
    expect(screen.getByRole('slider', { name: 'Height stretch' })).toHaveValue('1')
    expect(screen.getByRole('slider', { name: 'Chip opacity' })).toHaveValue('0.25')
    const chips = screen.getAllByRole('checkbox', { name: /^Show / }).map((c) => c.getAttribute('aria-label'))
    expect(chips).toEqual(['Show Flip chip', 'Show Carrier'])
  })

  it('stretches the height, hides a chip and the metal', () => {
    render(<StackView3D design={design} />)
    fireEvent.change(screen.getByRole('slider', { name: 'Height stretch' }), { target: { value: '20' } })
    expect(screen.getByText(/Height ×20/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Carrier' }))
    expect(screen.getByRole('checkbox', { name: 'Show Carrier' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Metal' }))
    expect(screen.getByRole('checkbox', { name: 'Metal' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Top' })) // no WebGL: it must not throw
  })

  it('cuts the view: an axis puts the plane in the middle of the stack, its place typed in µm, either side kept', () => {
    render(<StackView3D design={design} />)
    const section = screen.getByRole('group', { name: 'Section' })
    expect(screen.queryByRole('slider', { name: 'Section position' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cut z' }))
    expect(screen.getByRole('button', { name: 'Cut z' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('spinbutton', { name: 'Section position (µm)' }).value).toMatch(/^6(\.\d)?$/) // -0.5 .. 0.512 mm and the metal
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Section position (µm)' }), { target: { value: '8' } })
    expect(section).toHaveTextContent('z = 8 µm')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep the other side' }))
    expect(screen.getByRole('checkbox', { name: 'Keep the other side' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'No cut' }))
    expect(screen.queryByRole('slider', { name: 'Section position' })).toBeNull()
  })
})
