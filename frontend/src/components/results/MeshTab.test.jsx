import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.js'
import MeshTab from './MeshTab.jsx'

// MeshTab (Results page) draws the exported surface mesh of the objects the user ticks. data.mesh lists every object of
// the design: {name, material, file, triangles, ...} when its mesh was exported, or {skipped, error}
// when not (a line / wire has no surface; a vacuum object that has no mesh file in its export). Objects without a file cannot be ticked. The first 8 exported
// objects that are not vacuum start ticked; an exported vacuum (air) box is listed but starts unticked (it would dwarf
// the chip) and is shown by ticking it, All or its material toggle. Each object's mesh is fetched once, the first time it is
// ticked (api.results.mesh(aedtPath, design, setup, name)), with a spinner while it loads and the error under the
// object if it fails. Quick picks: Metal only, Metal layer (top view - the view turns to Top), All except substrate
// and vacuum (each shows exactly the exported objects of its kinds - utils/results.js objectKind), All, None, and one
// toggle per material (pressed when all its objects are ticked);
// a filter box narrows the list. The view: Top / Iso / Front / Side presets (every press re-applies the preset),
// Wireframe / Solid, a Z stretch (at least 0.1; not a number = 1). A readout gives "N object(s), T triangles (units)";
// solid shading is skipped above 60,000 triangles. The 3D view (MeshViewer) is stubbed to expose its inputs.

vi.mock('../MeshViewer.jsx', () => ({
  default: (p) => <pre data-testid="viewer">{JSON.stringify({ names: p.objects.map((o) => o.name), colors: p.objects.map((o) => o.color), mode: p.mode, zStretch: p.zStretch, preset: p.preset, presetKey: p.presetKey })}</pre>,
}))
const viewer = () => JSON.parse(screen.getByTestId('viewer').textContent)

const obj = (name, material, over = {}) => ({ name, material, file: `${name}.json`, triangles: 2, vertices: 4, ...over })
const tri = (n) => ({ vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: Array.from({ length: n * 3 }, () => 0), bbox: [0, 0, 0, 1, 1, 0] })

let mesh
beforeEach(() => {
  mesh = vi.spyOn(api.results, 'mesh').mockImplementation(async (p, d, s, name) => tri(name === 'big' ? 30001 : 2))
})
afterEach(() => vi.restoreAllMocks())

const DATA = {
  mesh: {
    units: 'um',
    objects: [
      obj('chip', 'silicon'),
      obj('pad1', 'aluminum'),
      obj('pad2', 'aluminum', { color: [10, 20, 30] }),
      { name: 'wire', material: 'pec', skipped: 'line' },
      { name: 'broken', error: 'export failed' },
    ],
  },
}
const mount = (data = DATA) => render(<MeshTab aedtPath="D:/p.aedt" design="D1" setup="S1" data={data} />)
const readout = () => document.querySelector('[data-tour="mesh-readout"]').textContent
const box = (name) => screen.getByRole('checkbox', { name: new RegExp(`^${name}`) })

// A design like the Simulate tab builds: a substrate, the vacuum box, metal sheets, port sheets.
const BUILT = {
  mesh: {
    units: 'mm',
    objects: [
      obj('substrate', 'cryo_silicon'),
      obj('vacuum_box', 'vacuum'),
      obj('metal_L1_1', '', { sheet: true }),
      obj('metal_L1_2', '', { sheet: true }),
      obj('Port1_sheet', '', { sheet: true }),
      obj('ground_bump', 'pec'),
    ],
  },
}

describe('MeshTab quick picks', () => {
  it('Metal only, Metal layer (top view) and All except substrate and vacuum show exactly their objects', async () => {
    mount(BUILT)
    await waitFor(() => expect(viewer().names).toHaveLength(5))
    fireEvent.click(screen.getByRole('button', { name: 'Metal only' }))
    await waitFor(() => expect(viewer().names).toEqual(['metal_L1_1', 'metal_L1_2', 'ground_bump']))
    const key = viewer().presetKey
    fireEvent.click(screen.getByRole('button', { name: 'Metal layer (top view)' }))
    await waitFor(() => expect(viewer().names).toEqual(['metal_L1_1', 'metal_L1_2', 'Port1_sheet', 'ground_bump']))
    expect(viewer().preset).toBe('top')
    expect(viewer().presetKey).toBe(key + 1)
    fireEvent.click(screen.getByRole('button', { name: 'Iso' }))
    fireEvent.click(screen.getByRole('button', { name: 'All except substrate and vacuum' }))
    await waitFor(() => expect(viewer().names).toEqual(['metal_L1_1', 'metal_L1_2', 'Port1_sheet', 'ground_bump']))
    expect(viewer().preset).toBe('iso') // only the metal layer pick turns the view
  })

  it('a pick with nothing of its kinds is not offered', async () => {
    mount({ mesh: { units: 'mm', objects: [obj('substrate', 'cryo_silicon')] } })
    await waitFor(() => expect(viewer().names).toEqual(['substrate']))
    expect(screen.getByRole('button', { name: 'Metal only' })).toBeDisabled()
  })
})

describe('MeshTab', () => {
  it('says when no mesh was exported', () => {
    mount({})
    expect(screen.getByText('No mesh was exported for this setup.')).toBeInTheDocument()
  })

  it('fetches and shows the exported objects; what cannot be drawn is listed but cannot be ticked', async () => {
    mount()
    await waitFor(() => expect(viewer().names).toEqual(['chip', 'pad1', 'pad2']))
    expect(mesh).toHaveBeenCalledWith('D:/p.aedt', 'D1', 'S1', 'chip')
    expect(mesh).toHaveBeenCalledTimes(3)
    expect(readout()).toBe('3 object(s), 6 triangles (um)') // 2 triangles each
    const list = screen.getByRole('list', { name: 'Objects' })
    expect(within(list).getByText('wire').closest('label')).toHaveTextContent('no surface')
    expect(within(list).getByText('broken').closest('label')).toHaveTextContent('failed')
    expect(within(list).getByText('broken').closest('label')).toHaveAttribute('title', 'export failed')
    for (const n of ['wire', 'broken']) expect(box(n)).toBeDisabled()
    expect(within(list).getByText('chip').closest('label')).toHaveTextContent('2 tri')
  })

  it('objects use their own color when they have one, else the palette by position - made readable on the view', async () => {
    // the hue is kept, the lightness held to 22-42 % on the light view: rgb(10, 20, 30) (very dark) comes up to 22 %
    mount()
    await waitFor(() => expect(viewer().names).toHaveLength(3))
    expect(viewer().colors).toEqual(['hsl(220, 84%, 42%)', 'hsl(0, 64%, 42%)', 'hsl(210, 50%, 22%)'])
  })

  it('on the dark theme the same objects are drawn light (62-85 %)', async () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    try {
      mount()
      await waitFor(() => expect(viewer().names).toHaveLength(3))
      expect(viewer().colors).toEqual(['hsl(220, 84%, 62%)', 'hsl(0, 64%, 62%)', 'hsl(210, 50%, 62%)'])
    } finally {
      document.documentElement.removeAttribute('data-theme')
    }
  })

  it('only the first 8 exported objects start ticked', async () => {
    const many = { mesh: { units: 'mm', objects: Array.from({ length: 10 }, (_, i) => obj(`o${i}`, 'm')) } }
    mount(many)
    await waitFor(() => expect(viewer().names).toHaveLength(8))
    expect(box('o8')).not.toBeChecked()
    expect(mesh).toHaveBeenCalledTimes(8)
  })

  it('the exported vacuum box is listed but starts unticked; the 8 are counted without it', async () => {
    const objects = [obj('vacuum_box', 'vacuum'), ...Array.from({ length: 9 }, (_, i) => obj(`o${i}`, 'm')), obj('Air', 'AIR')]
    mount({ mesh: { units: 'mm', objects } })
    await waitFor(() => expect(viewer().names).toEqual(['o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7']))
    expect(mesh.mock.calls.map((c) => c[3])).not.toContain('vacuum_box')
    expect(box('vacuum_box')).toBeEnabled()
    expect(box('vacuum_box')).not.toBeChecked()
    expect(box('Air')).not.toBeChecked() // air counts as vacuum, whatever the case
    expect(screen.getByText('vacuum_box').closest('label')).toHaveTextContent('2 tri')
    fireEvent.click(box('vacuum_box'))
    await waitFor(() => expect(viewer().names).toContain('vacuum_box'))
    fireEvent.click(screen.getByRole('button', { name: 'None' }))
    fireEvent.click(within(screen.getByLabelText('By material')).getByRole('button', { name: 'AIR' }))
    await waitFor(() => expect(viewer().names).toEqual(['Air']))
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(() => expect(viewer().names).toHaveLength(11))
  })

  it('unticking hides an object; ticking it again does not fetch it a second time', async () => {
    mount()
    await waitFor(() => expect(viewer().names).toHaveLength(3))
    fireEvent.click(box('chip'))
    expect(viewer().names).toEqual(['pad1', 'pad2'])
    fireEvent.click(box('chip'))
    expect(viewer().names).toEqual(['chip', 'pad1', 'pad2'])
    expect(mesh.mock.calls.filter((c) => c[3] === 'chip')).toHaveLength(1)
  })

  it('None, All and the material toggles', async () => {
    mount()
    await waitFor(() => expect(viewer().names).toHaveLength(3))
    fireEvent.click(screen.getByRole('button', { name: 'None' }))
    expect(viewer().names).toEqual([])
    const materials = screen.getByLabelText('By material')
    // only materials with exported objects get a toggle
    expect(within(materials).getAllByRole('button').map((b) => b.textContent)).toEqual(['aluminum', 'silicon'])
    const al = within(materials).getByRole('button', { name: 'aluminum' })
    expect(al).toHaveAttribute('aria-pressed', 'false')
    expect(al).toHaveAttribute('title', '2 object(s)')
    fireEvent.click(al)
    expect(viewer().names).toEqual(['pad1', 'pad2'])
    expect(al).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(al)
    expect(viewer().names).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(viewer().names).toEqual(['chip', 'pad1', 'pad2'])
  })

  it('the filter narrows the list by name, ignoring case', () => {
    mount()
    fireEvent.change(screen.getByLabelText('Filter objects'), { target: { value: 'PAD' } })
    const list = screen.getByRole('list', { name: 'Objects' })
    expect([...list.querySelectorAll('.results-objname')].map((s) => s.textContent)).toEqual(['pad1', 'pad2'])
  })

  it('shows a spinner while an object loads and the error if it cannot be loaded', async () => {
    let fail
    mesh.mockImplementation((p, d, s, name) => (name === 'chip' ? new Promise((_, rej) => { fail = rej }) : Promise.resolve(tri(1))))
    mount()
    const chipRow = screen.getByText('chip').closest('li')
    expect(within(chipRow).getByLabelText('Loading')).toBeInTheDocument()
    await act(async () => fail(new Error('404 No mesh file for chip')))
    expect(within(chipRow).queryByLabelText('Loading')).toBeNull()
    expect(within(chipRow).getByText('No mesh file for chip')).toBeInTheDocument()
    expect(viewer().names).toEqual(['pad1', 'pad2'])
  })

  it('view presets, style and Z stretch go to the viewer; pressing a preset again re-applies it', () => {
    mount()
    expect(viewer()).toMatchObject({ preset: 'iso', mode: 'wire', zStretch: 1, presetKey: 0 })
    const views = screen.getByRole('group', { name: 'View' })
    fireEvent.click(within(views).getByRole('button', { name: 'Top' }))
    fireEvent.click(within(views).getByRole('button', { name: 'Top' }))
    expect(viewer()).toMatchObject({ preset: 'top', presetKey: 2 })
    expect(within(views).getByRole('button', { name: 'Top' })).toHaveClass('active')
    fireEvent.click(screen.getByRole('button', { name: 'Solid' }))
    expect(viewer().mode).toBe('solid')
    fireEvent.change(screen.getByLabelText('Z stretch'), { target: { value: '5' } })
    expect(viewer().zStretch).toBe(5)
    fireEvent.change(screen.getByLabelText('Z stretch'), { target: { value: '0.01' } })
    expect(viewer().zStretch).toBe(0.1)
    fireEvent.change(screen.getByLabelText('Z stretch'), { target: { value: '' } })
    expect(viewer().zStretch).toBe(1)
  })

  it('solid shading of more than 60,000 triangles falls back to the wireframe, and says so', async () => {
    mesh.mockImplementation(async () => tri(30001))
    mount({ mesh: { units: 'mm', objects: [obj('big', 'm'), obj('big2', 'm')] } })
    await waitFor(() => expect(readout()).toBe('2 object(s), 60002 triangles (mm)'))
    expect(screen.queryByText(/Solid shading is skipped/)).toBeNull() // only in solid mode
    fireEvent.click(screen.getByRole('button', { name: 'Solid' }))
    expect(screen.getByText('Solid shading is skipped above 60,000 triangles - showing the wireframe.')).toBeInTheDocument()
  })
})
