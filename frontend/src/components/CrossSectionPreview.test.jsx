import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import CrossSectionPreview, { crossSectionLayout } from './CrossSectionPreview.jsx'

// The cut a Q2D build makes, drawn before it is built (components/CrossSectionPreview.jsx): a chip of a stack shows every
// chip along the line - the top one face down, over the middle of the line - with the gap between them and the metal.

const stacked = {
  stacked: true,
  length_um: 900,
  nets: { signals: ['L1_cpw', 'L2_res'], ground: true },
  substrates: [
    { chip: 'chip1', label: 'Level 1', material: 'silicon', z0_um: -430, z1_um: 0, thickness_um: 430, intervals: [[0, 900]], flipped: false },
    { chip: 'chip2', label: 'Level 2', material: 'sapphire', z0_um: 10, z1_um: 440, thickness_um: 430, intervals: [[50, 850]], flipped: true },
  ],
  layers: [
    { name: 'L1_Metal', z0_um: 0, z1_um: 0.2, conductors: [{ net: 'ground', ground: true, intervals: [[0, 439], [461, 900]] }, { net: 'L1_cpw', ground: false, intervals: [[445, 455]] }] },
    { name: 'L2_Metal', down: true, z0_um: 10, z1_um: 9.8, conductors: [{ net: 'L2_res', ground: false, intervals: [[420, 430]] }] },
  ],
}

describe('CrossSectionPreview', () => {
  afterEach(() => vi.restoreAllMocks())

  it('lays out the chips top first, the gap between them, each metal on the face it sits on', () => {
    const { blocks, bars } = crossSectionLayout(stacked)
    expect(blocks.map((b) => [b.chip, b.gap])).toEqual([['chip2', 10], ['chip1', null]])
    const top = blocks[0]
    const bottom = blocks[1]
    const res = bars.find((b) => b.net === 'L2_res')
    const cpw = bars.find((b) => b.net === 'L1_cpw')
    expect(res.y0).toBe(top.bottom) // under the flipped chip's face
    expect(cpw.y0).toBe(bottom.top - 5) // on the upright chip's face
    expect(res.x0).toBeLessThan(cpw.x0) // s 420 before 445
  })

  it('asks the backend for the cut and draws it: both chips, the gap, the signal conductors', async () => {
    const spy = vi.spyOn(api.sim, 'crossSection').mockResolvedValue(stacked)
    render(<CrossSectionPreview settings={{ model: { xsec_x1: -0.45 } }} complete />)
    const fig = await screen.findByRole('figure', { name: 'Cross-section preview' })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(fig).toHaveAttribute('data-stacked', 'true')
    expect(fig.querySelectorAll('[data-substrate]')).toHaveLength(2)
    expect(fig).toHaveTextContent('Level 2')
    expect(fig).toHaveTextContent('face down')
    expect(fig).toHaveTextContent('gap 10 µm')
    expect([...fig.querySelectorAll('.xs-signal')].map((r) => r.dataset.net)).toEqual(['L1_cpw', 'L2_res'])
  })

  it('says why there is nothing to draw', async () => {
    vi.spyOn(api.sim, 'crossSection').mockRejectedValue(new Error('400 The cross-section line crosses no metal on any chip: draw it across the conductors.'))
    render(<CrossSectionPreview settings={{ model: {} }} complete />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('crosses no metal on any chip'))
  })

  it('a request that fails with no error object still ends the loading and shows what it failed with', async () => {
    vi.spyOn(api.sim, 'crossSection').mockRejectedValue(undefined)
    render(<CrossSectionPreview settings={{ model: {} }} complete />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('undefined'))
  })
})
