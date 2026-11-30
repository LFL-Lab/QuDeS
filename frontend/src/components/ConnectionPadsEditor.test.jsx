import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ConnectionPadsEditor from './ConnectionPadsEditor.jsx'

const POCKET = { name: 'connection_pads', type: 'json', default: {}, pad_defaults: { pad_gap: '15um', pad_width: '125um', cpw_extend: '100um', loc_W: '+1', loc_H: '+1' } }
const CROSS = { name: 'connection_pads', type: 'json', default: { a: { connector_location: '0' } }, pad_defaults: { connector_type: '0', claw_length: '30um', ground_spacing_back: null, connector_location: '0' } }

describe('the connection pads editor', () => {
  afterEach(cleanup)

  it('says there are no pads, and Add a pad puts one in a corner', () => {
    const onChange = vi.fn()
    render(<ConnectionPadsEditor spec={POCKET} onChange={onChange} component="TransmonPocket" />)
    expect(screen.getByText(/No pads/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add a pad/ }))
    expect(onChange).toHaveBeenCalledWith({ TR: { loc_W: 1, loc_H: 1 } }) // named after its place
  })

  it('a pocket pad is moved by clicking a corner of the pocket', () => {
    const onChange = vi.fn()
    render(<ConnectionPadsEditor spec={POCKET} value={{ a: { loc_W: 1, loc_H: 1, pad_gap: '9um' } }} onChange={onChange} component="TransmonPocket" />)
    expect(screen.getByRole('button', { name: 'Pad a: top right' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: /middle/ })).toBeNull() // the plain pocket has corners only
    fireEvent.click(screen.getByRole('button', { name: 'Pad a: bottom left' }))
    expect(onChange).toHaveBeenCalledWith({ a: { loc_W: -1, loc_H: -1, pad_gap: '9um' } }) // its sizes stay
  })

  it('a pad on another pad is marked, and the 6-pad variant also has the middle of a side', () => {
    render(<ConnectionPadsEditor spec={POCKET} value={{ a: { loc_W: 1, loc_H: 1 }, b: { loc_W: 1, loc_H: 1 } }} onChange={() => {}} component="TransmonPocket6" />)
    expect(screen.getByRole('button', { name: 'Pad a: top right' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Pad b: top right' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Pad a: top center' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pad a: middle left' })).toBeInTheDocument()
  })

  it('a cross pad is moved to another arm and given a connector type', () => {
    const onChange = vi.fn()
    render(<ConnectionPadsEditor spec={CROSS} value={undefined} onChange={onChange} component="TransmonCross" />)
    expect(screen.getByRole('button', { name: 'Pad a: west arm' })).toHaveAttribute('aria-pressed', 'true') // the starter pad
    fireEvent.click(screen.getByRole('button', { name: 'Pad a: north arm' }))
    expect(onChange).toHaveBeenLastCalledWith({ a: { connector_location: '90' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Connector type of pad a' }), { target: { value: '1' } })
    expect(onChange).toHaveBeenLastCalledWith({ a: { connector_location: '0', connector_type: '1' } })
  })

  it('sizes show the default until changed, and an emptied box goes back to it', () => {
    const onChange = vi.fn()
    render(<ConnectionPadsEditor spec={POCKET} value={{ a: { loc_W: 1, loc_H: 1, pad_gap: '9um' } }} onChange={onChange} component="TransmonPocket" />)
    fireEvent.click(screen.getByText('Sizes'))
    expect(screen.getByRole('textbox', { name: 'Pad a pad_width' })).toHaveAttribute('placeholder', '125um')
    expect(screen.getByRole('textbox', { name: 'Pad a pad_gap' })).toHaveValue('9um')
    fireEvent.change(screen.getByRole('textbox', { name: 'Pad a pad_width' }), { target: { value: '200um' } })
    expect(onChange).toHaveBeenLastCalledWith({ a: { loc_W: 1, loc_H: 1, pad_gap: '9um', pad_width: '200um' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Pad a pad_gap' }), { target: { value: '' } })
    expect(onChange).toHaveBeenLastCalledWith({ a: { loc_W: 1, loc_H: 1 } })
  })

  it('removes a pad and renames one, refusing a name that is taken', () => {
    const onChange = vi.fn()
    render(<ConnectionPadsEditor spec={POCKET} value={{ a: { loc_W: 1, loc_H: 1 }, b: { loc_W: -1, loc_H: 1 } }} onChange={onChange} component="TransmonPocket" />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove pad a' }))
    expect(onChange).toHaveBeenLastCalledWith({ b: { loc_W: -1, loc_H: 1 } })
    const name = screen.getByRole('textbox', { name: 'Name of pad a' })
    fireEvent.change(name, { target: { value: 'b' } })
    fireEvent.blur(name)
    expect(screen.getByRole('alert')).toHaveTextContent(/already a pad/)
    fireEvent.change(name, { target: { value: 'readout' } })
    fireEvent.blur(name)
    expect(onChange).toHaveBeenLastCalledWith({ readout: { loc_W: 1, loc_H: 1 }, b: { loc_W: -1, loc_H: 1 } })
  })

  it('the dict can still be edited as JSON; a bad one is refused', () => {
    const onChange = vi.fn()
    render(<ConnectionPadsEditor spec={POCKET} value={{ a: { loc_W: 1, loc_H: 1 } }} onChange={onChange} component="TransmonPocket" />)
    const box = screen.getByRole('textbox', { name: 'Connection pads as JSON' })
    fireEvent.change(box, { target: { value: '{"z": {"loc_W": -1, "loc_H": -1}}' } })
    fireEvent.blur(box)
    expect(onChange).toHaveBeenLastCalledWith({ z: { loc_W: -1, loc_H: -1 } })
    onChange.mockClear()
    fireEvent.change(box, { target: { value: '[1]' } })
    fireEvent.blur(box)
    expect(onChange).not.toHaveBeenCalled()
    expect(within(box.closest('details')).getByText(/Not a valid dict/)).toBeInTheDocument()
  })
})
