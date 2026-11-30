import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import GroundFilletsPanel from './GroundFilletsPanel.jsx'
import { addCornerFillets, addGroundFillet, convertFilletRegion, groundFilletsOf } from '../utils/stackDoc.js'

const chip = (id, flipped = false, dx = 0) => ({ id, name: id, size_x: 5, size_y: 5, thickness: 0.5, material: 'silicon', flipped, dx, dy: 0, gap: 0.01 })
const flipDoc = { tool: 'metal', name: 'f', chip: { size_x: 5, size_y: 5 }, stack: [chip('c1'), chip('c2', true, 0.2)], instances: [], connections: [] }

function Harness({ start, onDoc, added, onPick = () => {}, onApply = () => {}, onConvert = () => {}, picking = false, corners = null, picked = 0 }) {
  const [doc, setDoc] = useState(start)
  onDoc(doc)
  return (
    <GroundFilletsPanel doc={doc} setDoc={setDoc} chipId="c2" chipName="Level 2" picking={picking} onPick={onPick} radiusUm="5" setRadiusUm={() => {}}
      corners={corners} picked={picked} onApply={onApply} onClearPicked={() => {}} selected={null} onSelect={() => {}} added={added} onConvert={onConvert} />
  )
}

describe('ground fillets, corner by corner', () => {
  it('picked corners on a flipped chip become one entry each, in the shared frame; picking one again changes its radius', () => {
    const { doc, ids } = addCornerFillets(flipDoc, 'c2', [[0.1, 0.5], [0.3, 0.2]], 0.005)
    expect(ids).toEqual(['GF1', 'GF2'])
    // x_shared = dx - x for a flipped chip: 0.2 - 0.1 = 0.1, 0.2 - 0.3 = -0.1
    expect(doc.ground_fillets).toEqual([{ id: 'GF1', chip: 'c2', radius: 0.005, at: [0.1, 0.5] }, { id: 'GF2', chip: 'c2', radius: 0.005, at: [-0.1, 0.2] }])
    expect(groundFilletsOf(doc, 'c2')[1].localAt[0]).toBeCloseTo(0.3, 9)
    const again = addCornerFillets(doc, 'c2', [[0.1, 0.5]], 0.008)
    expect(again.ids).toEqual([])
    expect(again.doc.ground_fillets.map((f) => f.radius)).toEqual([0.008, 0.005])
  })

  it('a region is converted into one corner entry per corner it rounds, in its place, with its radius', () => {
    const region = addGroundFillet(flipDoc, 'c2', [0, 0, 1, 1], 0.004).doc
    const withCorner = addCornerFillets(region, 'c2', [[0.5, 0.5]], 0.005).doc
    const { doc, ids } = convertFilletRegion(withCorner, 'GF1', [{ at: [0.1, 0.2] }, { at: [0.15, 0.25] }])
    expect(ids).toEqual(['GF1', 'GF3'])
    expect(doc.ground_fillets).toEqual([
      { id: 'GF1', chip: 'c2', radius: 0.004, at: [0.1, 0.2] }, { id: 'GF3', chip: 'c2', radius: 0.004, at: [0.15, 0.25] },
      { id: 'GF2', chip: 'c2', radius: 0.005, at: [-0.3, 0.5] },
    ])
  })

  it('Pick corners, how many can be rounded, Apply to the picked ones; each corner listed with its radius and a bin', () => {
    let doc
    const start = addCornerFillets(flipDoc, 'c2', [[0.1, 0.5]], 0.005).doc
    const onPick = vi.fn()
    const onApply = vi.fn()
    render(<Harness start={start} onDoc={(d) => (doc = d)} added={{ cut: [[[]], [[]]], fill: [[[]]] }} onPick={onPick} onApply={onApply} picking
      corners={{ list: [{}, {}, {}], loading: false, error: null }} picked={2} />)
    expect(screen.getByTestId('corner-pick')).toHaveTextContent('3 corners can be rounded at 5 µm')
    fireEvent.click(screen.getByRole('button', { name: 'Apply to 2 corners' }))
    expect(onApply).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Pick corners' }))
    expect(onPick).toHaveBeenCalledWith(false)
    expect(screen.getByTestId('ground-fillet-count')).toHaveTextContent('3 rounded (2 cut, 1 filled)')
    const r = screen.getByRole('textbox', { name: 'Radius of GF1 (µm)' })
    fireEvent.change(r, { target: { value: '8' } })
    fireEvent.blur(r)
    expect(doc.ground_fillets[0].radius).toBe(0.008)
    fireEvent.click(screen.getByRole('button', { name: 'Remove GF1' }))
    expect(doc.ground_fillets).toBeUndefined()
  })

  it('a region entry offers Convert to corners once the build says which corners it rounds', () => {
    const onConvert = vi.fn()
    const start = addGroundFillet(flipDoc, 'c2', [0, 0, 1, 1], 0.005).doc
    render(<Harness start={start} onDoc={() => {}} added={{ cut: [], fill: [], corners: [{ entry: 'GF1', at: [0, 0] }, { entry: 'GF1', at: [1, 1] }] }} onConvert={onConvert} />)
    expect(screen.getByText('region')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'To corners (2)' }))
    expect(onConvert).toHaveBeenCalledWith('GF1')
  })
})

describe('ground patches', () => {
  it('a fix on a flipped chip is stored in the shared frame, listed with what it fixed, and removed by its bin', async () => {
    const { addGroundPatch, groundPatchesOf } = await import('../utils/stackDoc.js')
    const GroundPatchesPanel = (await import('./GroundPatchesPanel.jsx')).default
    const { doc: withPatch, id } = addGroundPatch(flipDoc, 'c2', 'fill', [[0.1, 0], [0.15, 0], [0.15, 0.05]], 'G2', 'Close gap: gap 80 nm wide')
    expect(id).toBe('GP1')
    expect(withPatch.ground_patches[0]).toMatchObject({ chip: 'c2', kind: 'fill', polygon: [[0.1, 0], [0.05, 0], [0.05, 0.05]], rule: 'G2' })
    expect(groundPatchesOf(withPatch, 'c2')[0].local[1][0]).toBeCloseTo(0.15, 9)
    expect(groundPatchesOf(withPatch, 'c1')).toEqual([])
    let doc
    function H() {
      const [d, setD] = useState(withPatch)
      doc = d
      return <GroundPatchesPanel doc={d} setDoc={setD} chipId="c2" />
    }
    render(<H />)
    expect(screen.getByRole('region', { name: 'Ground patches' })).toHaveTextContent('fill · G2 · Close gap: gap 80 nm wide')
    fireEvent.click(screen.getByRole('button', { name: 'Remove GP1' }))
    expect(doc.ground_patches).toBeUndefined()
    expect(screen.queryByRole('region', { name: 'Ground patches' })).toBeNull()
  })
})

describe('the rounded corners on the canvas', () => {
  it('a switch in the Ground fillets box shows the ground edits on the canvas or not', () => {
    const set = vi.fn()
    const start = addGroundFillet(flipDoc, 'c2', [0, 0, 1, 1], 0.005).doc
    render(<GroundFilletsPanel doc={start} setDoc={() => {}} chipId="c2" chipName="Level 2" picking={false} onPick={() => {}} radiusUm="5" setRadiusUm={() => {}}
      selected={null} onSelect={() => {}} added={{ cut: [], fill: [] }} marks={{ on: true, set }} />)
    const box = screen.getByRole('checkbox', { name: /Show ground edits on the canvas/ })
    expect(box).toBeChecked()
    expect(box.closest('label')).toHaveTextContent('on canvas')
    fireEvent.click(box)
    expect(set).toHaveBeenCalledWith(false)
  })
})
