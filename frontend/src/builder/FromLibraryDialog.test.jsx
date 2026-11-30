import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import FromLibraryDialog from './FromLibraryDialog.jsx'

// "Start from a library component" (builder/FromLibraryDialog.jsx): the Component builder's way to begin a new component
// from one a Design-tab tool already has.
//
// - The Library dropdown picks the tool (Qiskit Metal, gdsfactory, gdswell); it starts at `initialTool`. Each tool's list
//   comes from GET /layout/library/<tool> ({ components: [{ name, category, doc, params }] }); while it loads the dialog
//   says "Reading the library…", a failure is shown (without the HTTP status number) and the list stays empty. Changing
//   the tool reads that tool's list and forgets the component picked.
// - The search box filters by name or category (case-insensitive); nothing left shows "Nothing matches.".
// - Picking a component shows its doc and one field per parameter, by type: a checkbox (boolean), a dropdown (choice), two
//   number fields (pair), and a text field for number / integer (rounded) / json (parsed when it parses, else the text) /
//   text. A field shows the parameter's default until changed (and again when a number is cleared). Picking another component clears what was typed.
// - "Start from <name>" (disabled until a component is picked) sends POST /sketch/from-library with only the parameters
//   given a value (blank ones are left out), then calls onStart(definition, warnings, { tool, component }). A refusal is
//   shown as an alert (without the status number) and the dialog stays open. Cancel calls onClose.

const api = vi.hoisted(() => ({ layout: { library: vi.fn() }, sketch: { fromLibrary: vi.fn() } }))
vi.mock('../api/client.js', () => ({ api }))

const METAL = [
  {
    name: 'TransmonPocket',
    category: 'qubits',
    doc: 'A transmon in a pocket.',
    params: [
      { name: 'pad_width', type: 'number', unit: 'um', default: 455 },
      { name: 'fingers', type: 'integer', default: 3 },
      { name: 'flip', type: 'boolean', default: true },
      { name: 'orientation', type: 'choice', choices: ['0', '90', '180'], default: '90' },
      { name: 'offset', type: 'pair', default: [1, 2] },
      { name: 'connection_pads', type: 'json', default: { a: 1 } },
      { name: 'layer_name', type: 'string', default: 'metal', label: 'The layer' },
    ],
  },
  { name: 'RouteMeander', category: 'routing', doc: '', params: [] },
  { name: 'LaunchpadWirebond', category: 'terminations', params: [] },
]

describe('From library dialog', () => {
  let onStart
  let onClose

  beforeEach(() => {
    onStart = vi.fn()
    onClose = vi.fn()
    api.layout.library.mockImplementation(async (tool) => ({ components: tool === 'metal' ? METAL : [{ name: `${tool}_cell`, category: 'cells', params: [] }] }))
    api.sketch.fromLibrary.mockResolvedValue({ definition: { name: 'TransmonPocket' }, warnings: ['w1'] })
  })
  afterEach(() => vi.clearAllMocks())

  const open = async (props = {}) => {
    render(<FromLibraryDialog onStart={onStart} onClose={onClose} {...props} />)
    await screen.findByRole('button', { name: 'TransmonPocket' })
  }
  const list = () => within(screen.getByRole('list', { name: 'Components' }))
  const startButton = () => screen.getByRole('button', { name: /^Start from/ })

  it('reads the library of the initial tool, saying so while it loads', async () => {
    let resolve
    api.layout.library.mockReturnValueOnce(new Promise((r) => (resolve = r)))
    render(<FromLibraryDialog initialTool="metal" onStart={onStart} onClose={onClose} />)
    expect(screen.getByRole('dialog', { name: 'Start from a library component' })).toBeInTheDocument()
    expect(screen.getByText(/Reading the library/)).toBeInTheDocument()
    expect(screen.getByLabelText('Library')).toHaveValue('metal')
    expect(api.layout.library).toHaveBeenCalledWith('metal')
    await act(async () => resolve({ components: METAL }))
    expect(screen.queryByText(/Reading the library/)).toBeNull()
    expect(list().getAllByRole('button').map((b) => b.textContent)).toEqual(['TransmonPocket', 'RouteMeander', 'LaunchpadWirebond'])
    expect(list().getByText('qubits')).toBeInTheDocument()
  })

  it('a library that cannot be read says why, without the status number', async () => {
    api.layout.library.mockRejectedValueOnce(new Error('500 gdsfactory is not installed'))
    render(<FromLibraryDialog initialTool="gdsfactory" onStart={onStart} onClose={onClose} />)
    expect(await screen.findByText('gdsfactory is not installed')).toBeInTheDocument()
    expect(screen.queryByText(/Reading the library/)).toBeNull()
    expect(list().getByText('Nothing matches.')).toBeInTheDocument()
  })

  it('the search filters by name or category, ignoring case', async () => {
    await open()
    const search = screen.getByLabelText('Search the library')
    fireEvent.change(search, { target: { value: 'ROUTE' } })
    expect(list().getAllByRole('button').map((b) => b.textContent)).toEqual(['RouteMeander'])
    fireEvent.change(search, { target: { value: 'terminat' } })
    expect(list().getAllByRole('button').map((b) => b.textContent)).toEqual(['LaunchpadWirebond'])
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(list().getByText('Nothing matches.')).toBeInTheDocument()
    fireEvent.change(search, { target: { value: '  ' } })
    expect(list().getAllByRole('button')).toHaveLength(3)
  })

  it('Start is disabled until a component is picked; picking marks it and shows its doc and parameters with their defaults', async () => {
    await open()
    expect(startButton()).toBeDisabled()
    expect(startButton()).toHaveTextContent('Start from it')
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    expect(list().getByRole('button', { name: 'TransmonPocket' })).toHaveAttribute('aria-pressed', 'true')
    expect(startButton()).toBeEnabled()
    expect(startButton()).toHaveTextContent('Start from TransmonPocket')
    const params = within(screen.getByRole('group', { name: 'Parameters of TransmonPocket' }))
    expect(params.getByText('A transmon in a pocket.')).toBeInTheDocument()
    expect(params.getByLabelText('pad_width')).toHaveValue('455')
    expect(params.getByText('pad_width (um)')).toBeInTheDocument()
    expect(params.getByLabelText('fingers')).toHaveValue('3')
    expect(params.getByLabelText('flip')).toBeChecked()
    expect(params.getByLabelText('orientation')).toHaveValue('90')
    expect(params.getByLabelText('offset first')).toHaveValue('1')
    expect(params.getByLabelText('offset second')).toHaveValue('2')
    expect(params.getByLabelText('connection_pads')).toHaveValue('{"a":1}') // json shown as JSON text
    expect(params.getByLabelText('layer_name')).toHaveValue('metal')
    expect(params.getByLabelText('layer_name').closest('label')).toHaveAttribute('title', 'The layer')
  })

  it('a component without parameters says so', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'RouteMeander' }))
    expect(screen.getByText('No parameters to set.')).toBeInTheDocument()
  })

  it('Start sends only the parameters given a value, each parsed by its type, and hands the drawing over', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    const params = within(screen.getByRole('group', { name: 'Parameters of TransmonPocket' }))
    fireEvent.change(params.getByLabelText('pad_width'), { target: { value: '300.5' } })
    fireEvent.change(params.getByLabelText('fingers'), { target: { value: '4.6' } }) // an integer is rounded
    fireEvent.click(params.getByLabelText('flip')) // off
    fireEvent.change(params.getByLabelText('orientation'), { target: { value: '180' } })
    fireEvent.change(params.getByLabelText('offset second'), { target: { value: '7' } })
    fireEvent.change(params.getByLabelText('connection_pads'), { target: { value: '{"b": [1, 2]}' } })
    fireEvent.change(params.getByLabelText('layer_name'), { target: { value: '' } }) // blank: left out
    fireEvent.click(startButton())
    await waitFor(() => expect(onStart).toHaveBeenCalled())
    expect(api.sketch.fromLibrary).toHaveBeenCalledWith('metal', 'TransmonPocket', {
      pad_width: 300.5,
      fingers: 5,
      flip: false,
      orientation: '180',
      offset: [1, 7],
      connection_pads: { b: [1, 2] },
    })
    expect(onStart).toHaveBeenCalledWith({ name: 'TransmonPocket' }, ['w1'], { tool: 'metal', component: 'TransmonPocket' })
  })

  it('a number typed key by key keeps what is typed, and a value that is no number is not sent', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    const params = within(screen.getByRole('group', { name: 'Parameters of TransmonPocket' }))
    const width = params.getByLabelText('pad_width')
    for (const typed of ['-', '-0', '-0.', '-0.5']) {
      fireEvent.change(width, { target: { value: typed } })
      expect(width).toHaveValue(typed)
    }
    fireEvent.change(params.getByLabelText('offset second'), { target: { value: '2.' } })
    expect(params.getByLabelText('offset second')).toHaveValue('2.')
    fireEvent.click(startButton())
    await waitFor(() => expect(api.sketch.fromLibrary).toHaveBeenCalled())
    expect(api.sketch.fromLibrary.mock.calls[0][2]).toMatchObject({ pad_width: -0.5, offset: [1, 2] })
    api.sketch.fromLibrary.mockClear()
    fireEvent.change(width, { target: { value: 'abc' } })
    fireEvent.click(startButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('pad_width must be a number.')
    expect(api.sketch.fromLibrary).not.toHaveBeenCalled()
  })

  it('a cleared part of a pair is sent as the default part, not as 0', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    const params = within(screen.getByRole('group', { name: 'Parameters of TransmonPocket' }))
    fireEvent.change(params.getByLabelText('offset first'), { target: { value: '9' } })
    fireEvent.change(params.getByLabelText('offset second'), { target: { value: '' } })
    fireEvent.click(startButton())
    await waitFor(() => expect(api.sketch.fromLibrary).toHaveBeenCalled())
    expect(api.sketch.fromLibrary.mock.calls.at(-1)[2]).toMatchObject({ offset: [9, 2] })
  })

  it('a number cleared shows its default again and is left out (the backend uses the default); JSON that does not parse is sent as the text typed', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    const params = within(screen.getByRole('group', { name: 'Parameters of TransmonPocket' }))
    fireEvent.change(params.getByLabelText('pad_width'), { target: { value: ' ' } })
    fireEvent.change(params.getByLabelText('fingers'), { target: { value: '' } })
    fireEvent.change(params.getByLabelText('connection_pads'), { target: { value: '{not json' } })
    expect(params.getByLabelText('pad_width')).toHaveValue('455') // cleared: the field falls back to showing the default
    fireEvent.click(startButton())
    await waitFor(() => expect(api.sketch.fromLibrary).toHaveBeenCalled())
    expect(api.sketch.fromLibrary.mock.calls[0][2]).toEqual({ connection_pads: '{not json' })
  })

  it('warnings default to none when the backend sends none', async () => {
    api.sketch.fromLibrary.mockResolvedValueOnce({ definition: { name: 'RouteMeander' } })
    await open()
    fireEvent.click(list().getByRole('button', { name: 'RouteMeander' }))
    fireEvent.click(startButton())
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({ name: 'RouteMeander' }, [], { tool: 'metal', component: 'RouteMeander' }))
    expect(api.sketch.fromLibrary).toHaveBeenCalledWith('metal', 'RouteMeander', {})
  })

  it('picking another component forgets the values typed for the first', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    fireEvent.change(screen.getByLabelText('pad_width'), { target: { value: '1' } })
    fireEvent.click(list().getByRole('button', { name: 'RouteMeander' }))
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    expect(screen.getByLabelText('pad_width')).toHaveValue('455')
  })

  it('a refusal is shown as an alert and the dialog stays open; Start works again after it', async () => {
    let resolve
    api.sketch.fromLibrary.mockReturnValueOnce(new Promise((_, rej) => (resolve = rej)))
    await open()
    fireEvent.click(list().getByRole('button', { name: 'RouteMeander' }))
    fireEvent.click(startButton())
    expect(startButton()).toBeDisabled() // busy while the backend builds it
    await act(async () => resolve(new Error('422 RouteMeander needs two pins to route between')))
    expect(screen.getByRole('alert')).toHaveTextContent('RouteMeander needs two pins to route between')
    expect(onStart).not.toHaveBeenCalled()
    expect(startButton()).toBeEnabled()
  })

  it('changing the library reads that tool and forgets the component picked', async () => {
    await open()
    fireEvent.click(list().getByRole('button', { name: 'TransmonPocket' }))
    fireEvent.change(screen.getByLabelText('Library'), { target: { value: 'gdswell' } })
    expect(screen.queryByRole('group', { name: /Parameters of/ })).toBeNull()
    expect(await screen.findByRole('button', { name: 'gdswell_cell' })).toBeInTheDocument()
    expect(api.layout.library).toHaveBeenLastCalledWith('gdswell')
    expect(startButton()).toBeDisabled()
    expect([...screen.getByLabelText('Library').options].map((o) => o.textContent)).toEqual(['Qiskit Metal', 'gdsfactory', 'gdswell'])
  })

  it('an answer for a library no longer chosen is ignored', async () => {
    let resolveMetal
    api.layout.library.mockReturnValueOnce(new Promise((r) => (resolveMetal = r)))
    render(<FromLibraryDialog onStart={onStart} onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Library'), { target: { value: 'gdsfactory' } })
    await screen.findByRole('button', { name: 'gdsfactory_cell' })
    await act(async () => resolveMetal({ components: METAL }))
    expect(screen.queryByRole('button', { name: 'TransmonPocket' })).toBeNull()
  })

  it('Cancel closes the dialog', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
  })
})
