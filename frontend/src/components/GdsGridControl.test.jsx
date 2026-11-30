import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import GdsGridControl from './GdsGridControl.jsx'

// GdsGridControl: the design's GDS grid (components/GdsGridControl.jsx), in the Design tab and GDS 4 Fab.
//
// Inputs: `steps` (um, coarsest first) and onChange(steps). "One unit" shows one box, "Two-step snap" a coarse and a
// fine box, both in nanometers. Switching to two steps offers 5 nm then 1 nm; switching back keeps the fine step. A
// box that does not make a valid grid shows why and calls nothing.

describe('GdsGridControl', () => {
  it('shows the default single 1 nm unit', () => {
    render(<GdsGridControl steps={[0.001]} onChange={() => {}} />)
    expect(screen.getByLabelText('GDS grid kind').value).toBe('single')
    expect(screen.getByLabelText('Database unit (nm)').value).toBe('1')
    expect(screen.queryByLabelText('Coarse step (nm)')).toBeNull()
    expect(screen.getByLabelText('GDS grid in use').textContent).toBe('1 nm')
  })

  it('shows an imported design its finer unit', () => {
    render(<GdsGridControl steps={[0.0005]} onChange={() => {}} />)
    expect(screen.getByLabelText('Database unit (nm)').value).toBe('0.5')
  })

  it('turning on the two-step snap offers 5 nm then 1 nm, and turning it off keeps the fine step', () => {
    const onChange = vi.fn()
    const { rerender } = render(<GdsGridControl steps={[0.001]} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText('GDS grid kind'), { target: { value: 'two' } })
    expect(onChange).toHaveBeenLastCalledWith([0.005, 0.001])
    rerender(<GdsGridControl steps={[0.005, 0.001]} onChange={onChange} />)
    expect(screen.getByLabelText('Coarse step (nm)').value).toBe('5')
    expect(screen.getByLabelText('Fine step (nm)').value).toBe('1')
    expect(screen.getByLabelText('GDS grid in use').textContent).toBe('5 nm, then 1 nm')
    fireEvent.change(screen.getByLabelText('GDS grid kind'), { target: { value: 'single' } })
    expect(onChange).toHaveBeenLastCalledWith([0.001])
  })

  it('sets custom two-step values in nanometers', () => {
    const onChange = vi.fn()
    render(<GdsGridControl steps={[0.005, 0.001]} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText('Coarse step (nm)'), { target: { value: '10' } })
    expect(onChange).toHaveBeenLastCalledWith([0.01, 0.001])
  })

  it('says why a grid is not valid and does not change it', () => {
    const onChange = vi.fn()
    render(<GdsGridControl steps={[0.005, 0.001]} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText('Fine step (nm)'), { target: { value: '2' } })
    expect(screen.getByRole('alert').textContent).toMatch(/whole multiple/)
    fireEvent.change(screen.getByLabelText('Fine step (nm)'), { target: { value: '0' } })
    expect(screen.getByRole('alert').textContent).toMatch(/above 0/)
    fireEvent.change(screen.getByLabelText('Fine step (nm)'), { target: { value: '' } })
    expect(screen.getByRole('alert').textContent).toMatch(/number/)
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Fine step (nm)'), { target: { value: '2.5' } })
    expect(onChange).toHaveBeenLastCalledWith([0.005, 0.0025])
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
