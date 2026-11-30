import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AirbridgePanel, { AirbridgeOptions } from './AirbridgePanel.jsx'

const L = [[0, 0], [1, 0], [1, 0.5]] // the route's centerline as built: 1.5 mm
const design = {
  shapes: [
    { component: 'c1_route', subtract: false, centerlines: [L], path_width: 0.01, polygons: [] },
    { component: 'c1_route', subtract: true, centerlines: [L], path_width: 0.026, polygons: [] },
  ],
}
const entries = [
  { name: 'Airbridge', params: [{ name: 'crossover_length', type: 'string', default: '20um' }, { name: 'pad_gap', type: 'string', default: '2um' }] },
  { name: 'launch', params: [] },
]
const start = { tool: 'metal', name: 'a', chip: { size_x: 2, size_y: 2 }, instances: [], connections: [] }

function Harness({ onSelect, docRef }) {
  const [doc, setDoc] = useState(start)
  const [route, setRoute] = useState('c1')
  docRef.current = doc
  return (
    <>
      <AirbridgePanel doc={doc} setDoc={setDoc} routes={[{ id: 'c1', label: 'c1' }]} routeId={route} onRoute={setRoute} design={design}
        entries={entries} chip={null} chipOf={() => null} onSelect={onSelect} />
      <AirbridgeOptions doc={doc} setDoc={setDoc} entries={entries} ids={doc.instances.map((i) => i.id)} />
    </>
  )
}

describe('the Airbridges tool', () => {
  beforeEach(() => localStorage.clear())
  afterEach(cleanup)

  it('puts airbridges of the class down along the route, spanning its trace and gaps; selects and removes them', () => {
    const onSelect = vi.fn()
    const docRef = { current: null }
    render(<Harness onSelect={onSelect} docRef={docRef} />)
    expect(screen.getByRole('combobox', { name: 'Airbridge class' })).toHaveValue('Airbridge') // only the airbridge classes
    // no sizes by default: nothing can be placed until they are set
    expect(screen.getByRole('note')).toHaveTextContent('Set the spacing, the end margin, the shortest straight, the distance in from a straight\'s ends, the overhang')
    expect(screen.getByRole('button', { name: /^Place/ })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'Airbridge spacing (µm)' }), { target: { value: '400' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Airbridge end margin (µm)' }), { target: { value: '100' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Airbridge shortest straight (µm)' }), { target: { value: '30' } })
    fireEvent.change(screen.getByRole('textbox', { name: "Airbridge distance in from a straight's ends (µm)" }), { target: { value: '12' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Airbridge overhang (µm)' }), { target: { value: '4' } })
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.getByText(/Span the trace and gaps \(26\.0 µm\)/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Place (4)' }))
    expect(docRef.current.instances.map((i) => [i.id, i.x, i.y, i.rotation, i.params.crossover_length, i.on_route])).toEqual([
      ['AB1', 0.15, 0, 90, '34um', 'c1'], ['AB2', 0.55, 0, 90, '34um', 'c1'], ['AB3', 0.95, 0, 90, '34um', 'c1'], ['AB4', 1, 0.35, 180, '34um', 'c1'],
    ])
    expect(screen.getByRole('status')).toHaveTextContent('4 airbridges on c1, each spanning 34um.')
    expect(JSON.parse(localStorage.getItem('qudes.layout.airbridges.v1'))).toMatchObject({ spacing: 400, margin: 100, minRun: 30, clear: 12, overhang: 4 }) // remembered
    fireEvent.click(screen.getByRole('button', { name: /^Select \(4\)/ }))
    expect(onSelect).toHaveBeenLastCalledWith(['AB1', 'AB2', 'AB3', 'AB4'])
    fireEvent.click(screen.getByRole('button', { name: /Select all airbridges \(4\)/ }))
    expect(onSelect).toHaveBeenCalledTimes(2)
    // one option on all the selected ones
    fireEvent.change(screen.getByRole('combobox', { name: 'Airbridge option' }), { target: { value: 'pad_gap' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Airbridge option value' }), { target: { value: '3um' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set on 4 selected' }))
    expect(docRef.current.instances.every((i) => i.params.pad_gap === '3um')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Place again/ }))
    expect(docRef.current.instances.map((i) => i.params)).toEqual(Array(4).fill({ crossover_length: '34um' })) // put down afresh
    fireEvent.click(screen.getByRole('button', { name: "Remove the route's airbridges" }))
    expect(docRef.current.instances).toEqual([])
  })
})

describe('airbridges put down another way', () => {
  afterEach(cleanup)

  it('the ones over the route but not linked to it are offered to be linked, then work with the tool', () => {
    const plain = (id, x, y) => ({ id, component: 'Airbridge', params: {}, x, y, rotation: 90, mirror: false })
    const docRef = { current: null }
    function Linked() {
      const [doc, setDoc] = useState({ ...start, instances: [plain('AB7', 0.3, 0), plain('AB8', 0.5, 0.3)] }) // AB8 is off the route
      docRef.current = doc
      return <AirbridgePanel doc={doc} setDoc={setDoc} routes={[{ id: 'c1', label: 'c1' }]} routeId="c1" onRoute={() => {}} design={design} entries={entries} chip={null} chipOf={() => null} onSelect={() => {}} />
    }
    render(<Linked />)
    expect(screen.getByText('1 airbridge over c1 is not linked to it.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Link 1' }))
    expect(docRef.current.instances.map((i) => [i.id, i.on_route ?? null])).toEqual([['AB7', 'c1'], ['AB8', null]])
    expect(screen.getByRole('button', { name: /^Select \(1\)/ })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Link/ })).toBeNull()
  })
})
