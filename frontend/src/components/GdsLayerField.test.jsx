import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import GdsLayerField from './GdsLayerField.jsx'

const base = { tool: 'metal', name: 'g', chip: { size_x: 5, size_y: 5 }, instances: [{ id: 'Q1', component: 'X', params: {}, x: 0, y: 0, rotation: 0, mirror: false }], connections: [] }

function Harness({ start, onDoc, parts }) {
  const [doc, setDoc] = useState(start)
  onDoc(doc)
  return <GdsLayerField doc={doc} id="Q1" setDoc={setDoc} parts={parts} />
}

describe('the GDS layer of a structure', () => {
  it('is off unless set; a layer and datatype set it, parts narrow it, Clear takes it away', () => {
    let doc
    render(<Harness start={base} onDoc={(d) => (doc = d)} parts={['pad', 'lead']} />)
    expect(screen.getByText('GDS layer (optional)')).toBeInTheDocument()
    expect(doc.gds_layers).toBeUndefined()
    const layer = screen.getByRole('textbox', { name: 'GDS layer number of Q1' })
    fireEvent.change(layer, { target: { value: '7' } })
    fireEvent.blur(layer)
    expect(doc.gds_layers).toEqual([{ id: 'Q1', layer: 7, datatype: 0 }])
    const datatype = screen.getByRole('textbox', { name: 'GDS datatype of Q1' })
    fireEvent.change(datatype, { target: { value: '2' } })
    fireEvent.blur(datatype)
    expect(doc.gds_layers).toEqual([{ id: 'Q1', layer: 7, datatype: 2 }])
    fireEvent.click(screen.getByRole('checkbox', { name: /lead/ }))
    expect(doc.gds_layers).toEqual([{ id: 'Q1', layer: 7, datatype: 2, parts: ['pad'] }])
    fireEvent.change(layer, { target: { value: 'x' } })
    fireEvent.blur(layer)
    expect(doc.gds_layers[0].layer).toBe(7) // not a number: kept as it was
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(doc.gds_layers).toBeUndefined()
  })
})
