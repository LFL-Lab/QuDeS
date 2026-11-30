import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import OppositeCutoutField from './OppositeCutoutField.jsx'
import { facingChip, setOppositeCutout } from '../utils/stackDoc.js'

const chip = (id, flipped = false) => ({ id, name: id, size_x: 5, size_y: 5, thickness: 0.5, material: 'silicon', flipped, dx: 0, dy: 0, gap: 0.01 })
const flipDoc = {
  tool: 'gdsfactory', name: 'f', chip: { size_x: 5, size_y: 5 }, stack: [chip('c1'), chip('c2', true)],
  instances: [{ id: 'LP1', component: 'launcher', params: {}, x: 0, y: 0, rotation: 0, mirror: false, chip: 'c1' }],
  connections: [],
}

function Harness({ start, onDoc }) {
  const [doc, setDoc] = useState(start)
  onDoc(doc)
  return <OppositeCutoutField doc={doc} id="LP1" setDoc={setDoc} />
}

describe('the cut-out opposite a component', () => {
  it('the facing chip: the flip chip above a face-up chip, and back; none for two face-up chips', () => {
    expect(facingChip(flipDoc, 'c1').id).toBe('c2')
    expect(facingChip(flipDoc, 'c2').id).toBe('c1')
    expect(facingChip({ ...flipDoc, stack: [chip('c1'), chip('c2')] }, 'c1')).toBeNull()
  })

  it('is set with a spacing, changed, and taken away', () => {
    let doc
    render(<Harness start={flipDoc} onDoc={(d) => (doc = d)} />)
    const spacing = screen.getByRole('textbox', { name: 'Cut-out spacing of LP1' })
    // no spacing of the app's own: the box can be ticked once one is typed
    expect(spacing).toHaveValue('')
    expect(screen.getByRole('checkbox')).toBeDisabled()
    fireEvent.change(spacing, { target: { value: '8' } })
    fireEvent.click(screen.getByRole('checkbox'))
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.008 }])
    fireEvent.change(spacing, { target: { value: '6' } })
    fireEvent.blur(spacing)
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.006 }])
    fireEvent.click(screen.getByRole('checkbox'))
    expect(doc.opposite_cutouts).toBeUndefined()
  })

  it('a fillet rounds its corners, is kept when the spacing changes, and empty takes it away', () => {
    let doc
    render(<Harness start={setOppositeCutout(flipDoc, 'LP1', 0.005)} onDoc={(d) => (doc = d)} />)
    const fillet = screen.getByRole('textbox', { name: 'Cut-out fillet of LP1' })
    fireEvent.change(fillet, { target: { value: '4' } })
    fireEvent.blur(fillet)
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.005, fillet: 0.004 }])
    const spacing = screen.getByRole('textbox', { name: 'Cut-out spacing of LP1' })
    fireEvent.change(spacing, { target: { value: '8' } })
    fireEvent.blur(spacing)
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.008, fillet: 0.004 }])
    fireEvent.change(fillet, { target: { value: '' } })
    fireEvent.blur(fillet)
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.008 }])
  })

  it('is not offered on a chip that faces no other', () => {
    const { container } = render(<OppositeCutoutField doc={{ ...flipDoc, stack: [chip('c1'), chip('c2')] }} id="LP1" setDoc={() => {}} />)
    expect(container).toBeEmptyDOMElement()
    expect(setOppositeCutout(flipDoc, 'LP1', null)).toEqual(flipDoc)
  })
})

describe('the parts of a component cut out opposite', () => {
  it('are all of it until some are unticked; a part ticked again, or all of them, is all of it again', () => {
    let doc
    function Parts({ start }) {
      const [d, setD] = useState(start)
      doc = d
      return <OppositeCutoutField doc={d} id="LP1" setDoc={setD} parts={['prime_cpw', 'second_cpw']} />
    }
    render(<Parts start={setOppositeCutout(flipDoc, 'LP1', 0.005)} />)
    const box = (name) => screen.getByRole('checkbox', { name })
    expect(box('prime_cpw')).toBeChecked()
    expect(box('second_cpw')).toBeChecked()
    fireEvent.click(box('second_cpw'))
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.005, parts: ['prime_cpw'] }])
    fireEvent.click(box('prime_cpw')) // the last one stays: a cut-out of nothing is no cut-out
    expect(doc.opposite_cutouts[0].parts).toEqual(['prime_cpw'])
    fireEvent.change(screen.getByRole('textbox', { name: 'Cut-out spacing of LP1' }), { target: { value: '8' } })
    fireEvent.blur(screen.getByRole('textbox', { name: 'Cut-out spacing of LP1' }))
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.008, parts: ['prime_cpw'] }]) // a new spacing keeps the parts
    fireEvent.click(box('second_cpw'))
    expect(doc.opposite_cutouts).toEqual([{ id: 'LP1', spacing: 0.008 }])
  })
})
