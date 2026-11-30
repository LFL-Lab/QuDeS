// The 3D model window (components/SimModel3D.jsx): asks the backend for the model the build makes (POST /sim/scene) and
// draws it with three.js (no WebGL in jsdom: the drawing is left out there, the window and its controls are tested).
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import SimModel3D from './SimModel3D.jsx'

const SCENE = {
  units: 'um', substrate: [-500, -500, -430, 500, 500, 0], box: [-500, -600, -930, 500, 600, 1000],
  layers: [{ layer: 1, name: 'metal_L1', z0: 0, z1: 0.2, solid: true, material: 'pec', polygons: [] }],
  ports: [
    { name: 'W1', kind: 'wave', corners: [[-500, -75, -100], [-500, 75, -100], [-500, 75, 100], [-500, -75, 100]], error: null },
    { name: 'L1', kind: 'lumped', corners: [[50, -50, 0.2], [70, -50, 0.2], [70, 50, 0.2], [50, 50, 0.2]], error: null },
    { name: 'W2', kind: 'wave', corners: [], error: 'Needs the vacuum box.' },
  ],
  bounds: [[-500, -600, -930], [500, 600, 1000]],
}

describe('SimModel3D', () => {
  afterEach(() => vi.restoreAllMocks())

  it('asks for the model of the settings it was opened with and says what is in it', async () => {
    const spy = vi.spyOn(api.sim, 'scene').mockResolvedValue(SCENE)
    const settings = { model: { substrate_thickness: 430 } }
    render(<SimModel3D settings={settings} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: '3D model' })).toBeInTheDocument()
    await screen.findByTestId('sim3d-scene')
    expect(spy).toHaveBeenCalledWith(settings)
    const legend = screen.getByText(/Substrate 430 µm/)
    expect(legend).toHaveTextContent('vacuum box 1000 × 1200 × 1930 µm')
    expect(legend).toHaveTextContent('wave ports (red): W1, W2')
    expect(legend).toHaveTextContent('lumped ports (green): L1')
    expect(legend).toHaveTextContent('W2: Needs the vacuum box.')
  })

  it('parts can be hidden, heights stretched, views picked; Esc and the backdrop close it', async () => {
    vi.spyOn(api.sim, 'scene').mockResolvedValue(SCENE)
    const onClose = vi.fn()
    render(<SimModel3D settings={{ model: {} }} onClose={onClose} />)
    await screen.findByTestId('sim3d-scene')
    const box = screen.getByRole('checkbox', { name: /Vacuum box/ })
    expect(box).toBeChecked()
    fireEvent.click(box)
    expect(box).not.toBeChecked()
    fireEvent.change(screen.getByLabelText('Height stretch'), { target: { value: '10' } })
    expect(screen.getByLabelText('Height stretch')).toHaveValue('10')
    fireEvent.click(screen.getByRole('button', { name: /Top/ }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('dialog', { name: '3D model' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('a model that cannot be made says why', async () => {
    vi.spyOn(api.sim, 'scene').mockRejectedValue(new Error('400 The design has no chip outline.'))
    render(<SimModel3D settings={{ model: {} }} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The design has no chip outline.'))
  })

  it('a request that fails with no error object still ends the loading and shows what it failed with', async () => {
    vi.spyOn(api.sim, 'scene').mockRejectedValue(null)
    render(<SimModel3D settings={{ model: {} }} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('null'))
  })
})
