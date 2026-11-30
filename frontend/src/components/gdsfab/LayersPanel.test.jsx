import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LayersPanel from './LayersPanel.jsx'

// LayersPanel is the Layers tab of the GDS 4 Fab side bar. It lists the layout's layers (eye = visibility, color swatch,
// "layer/datatype" key, name, number of shapes); clicking a layer makes it the ACTIVE one (new shapes are drawn on it).
// "All" / "None" show / hide every layer. A small form adds a layer (number, datatype - default 0 - and a name).
// For the active layer it edits the metadata that is kept next to the GDS file: name, color, purpose (a fixed list
// plus whatever the layer already has), material, thickness (blank = none), description and free key / value pairs
// (rows with a blank key are dropped). It can delete the layer (asks first, saying how many shapes go with it) and
// renumber it (only to a different layer/datatype). The panel only reports intents: onAdd(layer, datatype, name),
// onMeta(key, fields), onDelete(key), onRenumber(key, layer, datatype), onActive(key), setVisible(map).

const layer = (key, over = {}) => ({
  key, layer: Number(key.split('/')[0]), datatype: Number(key.split('/')[1]), shapes: 3, name: '', color: '#e6194b',
  description: '', purpose: '', material: '', thickness: null, extra: {}, ...over,
})
const LAYERS = [layer('1/0', { name: 'M1', purpose: 'drawing', material: 'Al', thickness: 0.1, extra: { etch: 'dry', run: 7 } }), layer('2/0', { shapes: 1 })]

function mount(over = {}) {
  const h = { setVisible: vi.fn(), onActive: vi.fn(), onAdd: vi.fn(), onDelete: vi.fn(), onMeta: vi.fn(), onRenumber: vi.fn() }
  const props = { layers: LAYERS, visible: {}, active: null, busy: false, ...h, ...over }
  const r = render(<LayersPanel {...props} />)
  return { h, ...r, again: (more) => r.rerender(<LayersPanel {...props} {...more} />) }
}
const meta = () => screen.getByTestId('layer-meta')

describe('the layer list', () => {
  it('says how to start when the layout has no layers', () => {
    mount({ layers: [] })
    expect(screen.getByTestId('layer-list')).toHaveTextContent('No layers yet - add one below or draw a shape.')
    expect(screen.queryByTestId('layer-meta')).toBeNull()
  })

  it('shows key, name and shape count; a hidden layer has a faded swatch and a "Show" eye', () => {
    mount({ visible: { '2/0': false } })
    const row1 = screen.getByTestId('layer-1/0')
    expect(row1).toHaveTextContent('1/0')
    expect(row1).toHaveTextContent('M1')
    expect(row1).toHaveTextContent('3')
    const row2 = screen.getByTestId('layer-2/0')
    expect(within(row2).getByRole('button', { name: 'Show layer 2/0' })).toHaveAttribute('aria-pressed', 'false')
    expect(row2.querySelector('.gf-swatch')).toHaveStyle({ opacity: '0.3' })
  })

  it('the eye flips one layer; All / None set every layer', () => {
    const { h } = mount({ visible: { '2/0': false } })
    fireEvent.click(screen.getByRole('button', { name: 'Show layer 2/0' }))
    expect(h.setVisible).toHaveBeenLastCalledWith({ '2/0': true })
    fireEvent.click(screen.getByRole('button', { name: 'Hide layer 1/0' }))
    expect(h.setVisible).toHaveBeenLastCalledWith({ '2/0': false, '1/0': false })
    fireEvent.click(screen.getByRole('button', { name: 'None' }))
    expect(h.setVisible).toHaveBeenLastCalledWith({ '1/0': false, '2/0': false })
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(h.setVisible).toHaveBeenLastCalledWith({ '1/0': true, '2/0': true })
  })

  it('clicking a layer name makes it active; the active row is marked', () => {
    const { h } = mount({ active: '2/0' })
    expect(screen.getByTestId('layer-2/0')).toHaveClass('active')
    fireEvent.click(within(screen.getByTestId('layer-1/0')).getByText('1/0'))
    expect(h.onActive).toHaveBeenCalledWith('1/0')
  })
})

describe('adding a layer', () => {
  it('needs a layer number; the datatype defaults to 0 and the name is trimmed; the form then clears', () => {
    const { h } = mount()
    const add = screen.getByRole('button', { name: /Add/ })
    expect(add).toBeDisabled()
    fireEvent.change(screen.getByLabelText('New layer number'), { target: { value: '7' } })
    fireEvent.change(screen.getByLabelText('New layer datatype'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('New layer name'), { target: { value: '  JJ  ' } })
    fireEvent.click(add)
    expect(h.onAdd).toHaveBeenCalledWith(7, 0, 'JJ')
    expect(screen.getByLabelText('New layer number')).toHaveValue(null)
    expect(screen.getByLabelText('New layer datatype')).toHaveValue(0)
    expect(screen.getByLabelText('New layer name')).toHaveValue('')
  })

  it('submitting the form with Enter but no number does nothing', () => {
    const { h } = mount()
    fireEvent.submit(screen.getByRole('form', { name: 'Add a layer' }))
    expect(h.onAdd).not.toHaveBeenCalled()
  })

  it('is off while the page is busy', () => {
    mount({ busy: true })
    fireEvent.change(screen.getByLabelText('New layer number'), { target: { value: '7' } })
    expect(screen.getByRole('button', { name: /Add/ })).toBeDisabled()
  })
})

describe('metadata of the active layer', () => {
  it('fills the form from the layer, including its free properties', () => {
    mount({ active: '1/0' })
    expect(within(meta()).getByText('Layer 1/0 metadata')).toBeInTheDocument()
    expect(within(meta()).getByLabelText('Name')).toHaveValue('M1')
    expect(within(meta()).getByLabelText('Purpose')).toHaveValue('drawing')
    expect(within(meta()).getByLabelText('Material')).toHaveValue('Al')
    expect(within(meta()).getByLabelText('Thickness (um)')).toHaveValue(0.1)
    expect(within(meta()).getByLabelText('Property 1 key')).toHaveValue('etch')
    expect(within(meta()).getByLabelText('Property 2 value')).toHaveValue('7') // values are edited as text
  })

  it('offers the standard purposes, "(none)" for blank, plus the layer\'s own unusual purpose', () => {
    mount({ layers: [layer('1/0', { purpose: 'airbridge' })], active: '1/0' })
    const opts = [...within(meta()).getByLabelText('Purpose').querySelectorAll('option')].map((o) => o.textContent)
    expect(opts[0]).toBe('(none)')
    expect(opts).toEqual(expect.arrayContaining(['drawing', 'pin', 'etch', 'liftoff', 'airbridge']))
    expect(opts.filter((o) => o === 'airbridge')).toHaveLength(1)
  })

  it('saves every field; a blank thickness is sent as null and rows with a blank key are dropped', () => {
    const { h } = mount({ active: '1/0' })
    const m = meta()
    fireEvent.change(within(m).getByLabelText('Purpose'), { target: { value: 'pad' } })
    fireEvent.change(within(m).getByLabelText('Thickness (um)'), { target: { value: '' } })
    fireEvent.change(within(m).getByLabelText('Description'), { target: { value: 'Base metal' } })
    fireEvent.click(within(m).getByRole('button', { name: 'Remove property 1' }))
    fireEvent.click(within(m).getByRole('button', { name: '+ property' }))
    fireEvent.change(within(m).getByLabelText('Property 2 key'), { target: { value: '   ' } })
    fireEvent.change(within(m).getByLabelText('Property 2 value'), { target: { value: 'ignored' } })
    fireEvent.click(within(m).getByRole('button', { name: 'Save metadata' }))
    expect(h.onMeta).toHaveBeenCalledWith('1/0', {
      name: 'M1', color: '#e6194b', description: 'Base metal', purpose: 'pad', material: 'Al', thickness: null, extra: { run: '7' },
    })
  })

  it('the form follows the active layer and refreshes when the layer changes on the backend', () => {
    const { again } = mount({ active: '1/0' })
    fireEvent.change(within(meta()).getByLabelText('Name'), { target: { value: 'unsaved' } })
    again({ active: '2/0' })
    expect(within(meta()).getByText('Layer 2/0 metadata')).toBeInTheDocument()
    expect(within(meta()).getByLabelText('Name')).toHaveValue('')
    again({ active: '2/0', layers: [LAYERS[0], layer('2/0', { shapes: 1, name: 'renamed' })] })
    expect(within(meta()).getByLabelText('Name')).toHaveValue('renamed')
  })

  it('an active key that is not a layer shows no metadata', () => {
    mount({ active: '99/0' })
    expect(screen.queryByTestId('layer-meta')).toBeNull()
  })
})

describe('deleting and renumbering', () => {
  it('delete asks first ("Delete 1 shape?" - singular), No backs out, yes deletes', () => {
    const { h } = mount({ active: '2/0' })
    fireEvent.click(screen.getByRole('button', { name: /Delete layer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'No' }))
    expect(h.onDelete).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Delete layer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1 shape?' }))
    expect(h.onDelete).toHaveBeenCalledWith('2/0')
    expect(screen.getByRole('button', { name: /Delete layer/ })).toBeInTheDocument()
  })

  it('choosing another layer withdraws a pending delete question', () => {
    const { again } = mount({ active: '1/0' })
    fireEvent.click(screen.getByRole('button', { name: /Delete layer/ }))
    expect(screen.getByRole('button', { name: 'Delete 3 shapes?' })).toBeInTheDocument()
    again({ active: '2/0' })
    expect(screen.queryByRole('button', { name: /shapes?\?/ })).toBeNull()
  })

  it('renumber is off for the same layer/datatype or a blank number, and sends the new numbers', () => {
    const { h } = mount({ active: '1/0' })
    const btn = screen.getByRole('button', { name: 'Renumber' })
    expect(btn).toBeDisabled() // still 1/0
    fireEvent.change(screen.getByLabelText('Layer number'), { target: { value: '' } })
    expect(btn).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Layer number'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Datatype'), { target: { value: '' } })
    expect(btn).toBeDisabled() // a blank datatype means 0: 1/0 again
    fireEvent.change(screen.getByLabelText('Datatype'), { target: { value: '2' } })
    fireEvent.click(btn)
    expect(h.onRenumber).toHaveBeenCalledWith('1/0', 1, 2)
  })

  it('busy turns off delete, save and renumber', () => {
    mount({ active: '1/0', busy: true })
    expect(screen.getByRole('button', { name: /Delete layer/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save metadata' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Layer number'), { target: { value: '5' } })
    expect(screen.getByRole('button', { name: 'Renumber' })).toBeDisabled()
  })
})
