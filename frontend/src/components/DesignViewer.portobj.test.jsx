// DesignViewer: the "Port" select kind (mode 'portobj', key 4, toolbar Select > Port).
//
// Port objects are what a port-rule of Fine mesh applies to: wave ports,
// lumped ports and junction sheets (port or RLC). Each is a `[data-portobj]`
// element: `port:<id>` for a port, `jj:<point id>` for a junction.
//  - click          -> onPortObjectClick(key, false)    (replace the selection)
//  - Ctrl/Shift     -> onPortObjectClick(key, true)     (toggle)
//  - empty canvas   -> onPortObjectClick(null, false)   (clears)
//  - classes        `selected` (in selectedPortObjects), `hover` (under the pointer)
//  - junction wires themselves are not targets; outside Port mode nothing is clicked
//    (the ports / junction layers only catch the pointer in Port mode, see the CSS).
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LUMPED_PORT, POINT, WAVE_PORT, WIRE, makeDesign } from '../test-utils/designFixtures.js'
import { installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const props = { mode: 'portobj', ports: [LUMPED_PORT, WAVE_PORT], jjWires: [WIRE], jjPoints: [POINT] }
const port = (c, id) => c.querySelector(`[data-portobj="port:${id}"]`)
const jj = (c, id) => c.querySelector(`[data-portobj="jj:${id}"]`)

describe('the Port select kind', () => {
  it('key 4 switches to Port mode', () => {
    const v = renderViewer(makeDesign(), { mode: 'component' })
    fireEvent.keyDown(window, { key: '4' })
    expect(v.onModeChange).toHaveBeenCalledWith('portobj')
  })

  it('the Select dropdown has a Port entry that switches to mode portobj', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Port/ }))
    expect(v.onModeChange).toHaveBeenCalledWith('portobj')
  })

  it('the footer explains what to click', () => {
    const v = renderViewer(makeDesign(), props)
    expect(v.container.querySelector('.viewer-coords')).toHaveTextContent(/Click a wave port, lumped port or junction/)
  })
})

describe('junctions', () => {
  it('clicking the junction marker reports jj:<id>', () => {
    const v = renderViewer(makeDesign(), props)
    const marker = jj(v.container, 'p1').querySelector('circle:not(.portobj-hit)')
    v.pointer.click(0.3, 0.75, {}, marker)
    expect(v.onPortObjectClick).toHaveBeenCalledWith('jj:p1', false)
  })

  it('so does the larger invisible target around the marker', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.click(0.3, 0.75, { ctrlKey: true }, jj(v.container, 'p1').querySelector('.portobj-hit'))
    expect(v.onPortObjectClick).toHaveBeenCalledWith('jj:p1', true)
  })

  it('clicking the junction gap (built path or fallback polygon) reports it too', () => {
    const d = makeDesign({ jj_preview: { points: { p1: [{ name: 'JJ1', gap: [[[[0.29, 0.74], [0.31, 0.74], [0.31, 0.76], [0.29, 0.76], [0.29, 0.74]]]], line: [[0.3, 0.74], [0.3, 0.76]], drawn: false }] } } })
    const v = renderViewer(d, props)
    v.pointer.click(0.3, 0.75, {}, jj(v.container, 'p1').querySelector('path.jj-gap'))
    expect(v.onPortObjectClick).toHaveBeenCalledWith('jj:p1', false)
  })

  it('the wire itself is not a target: a click on it reports an empty click', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.click(0.3, 0.65, {}, v.container.querySelector('.jj-wire'))
    expect(v.onPortObjectClick).toHaveBeenCalledWith(null, false)
  })

  it('selected and hover classes', () => {
    const v = renderViewer(makeDesign(), { ...props, selectedPortObjects: ['jj:p1'] })
    expect(jj(v.container, 'p1')).toHaveClass('selected')
    v.rerender({ selectedPortObjects: [] })
    expect(jj(v.container, 'p1')).not.toHaveClass('selected')
    v.pointer.move(0.3, 0.75, {}, jj(v.container, 'p1').querySelector('circle'))
    expect(jj(v.container, 'p1')).toHaveClass('hover')
  })
})

describe('ports', () => {
  it('clicking a lumped port or a wave port reports port:<id>', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.click(0.7, 0.85, {}, port(v.container, 'p1').querySelector('polygon'))
    expect(v.onPortObjectClick).toHaveBeenLastCalledWith('port:p1', false)
    v.pointer.click(1, 0.5, { shiftKey: true }, port(v.container, 'p2').querySelector('.portobj-hit'))
    expect(v.onPortObjectClick).toHaveBeenLastCalledWith('port:p2', true)
  })

  it('selected ports get the selected class', () => {
    const v = renderViewer(makeDesign(), { ...props, selectedPortObjects: ['port:p2'] })
    expect(port(v.container, 'p2')).toHaveClass('selected')
    expect(port(v.container, 'p1')).not.toHaveClass('selected')
  })

  it('a click on empty canvas clears (null, not additive)', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.click(0.8, 0.3)
    expect(v.onPortObjectClick).toHaveBeenCalledWith(null, false)
  })

  it('outside Port mode a click never reports a port object', () => {
    const v = renderViewer(makeDesign(), { ...props, mode: 'metal' })
    v.pointer.click(0.7, 0.85, {}, port(v.container, 'p1').querySelector('polygon'))
    expect(v.onPortObjectClick).not.toHaveBeenCalled()
  })

  it('the Port mode hover outlines nothing in the shape layers (ports are not shapes)', () => {
    const v = renderViewer(makeDesign(), props)
    v.pointer.move(0.3, 0.5, {}, v.container.querySelector('.layer-metal [data-shape="0"]'))
    expect(v.onHover).not.toHaveBeenCalledWith('Q1')
  })
})
