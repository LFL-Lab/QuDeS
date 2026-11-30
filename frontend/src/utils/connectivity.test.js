import { describe, expect, it } from 'vitest'
import { withNetlist } from './connectivity.js'

describe('withNetlist', () => {
  const doc = {
    instances: [{ id: 'Q1', component: 'TransmonPocket' }, { id: 'R1', component: 'Resonator' }, { id: 'B1', component: 'Pad', chip: 'top' }],
    connections: [
      { id: 'c1', kind: 'route', a: { instance: 'Q1', port: 'a' }, b: { instance: 'R1', port: 'o1' }, params: { style: 'meander' } },
      { id: 'c2', kind: 'snap', a: { instance: 'R1', port: 'o2' }, b: { instance: 'B1', port: 'o' } },
    ],
  }
  const built = { Q1: { x: 0, ports: [{ name: 'a', x: 0.1, y: 0 }] }, R1: { ports: [{ name: 'o1', x: 0.2, y: 0 }] } }

  it('packs each instance with its class and built pins, and the connections, into the design', () => {
    const out = withNetlist({ units: 'mm', shapes: [] }, doc, built)
    expect(out.units).toBe('mm')
    expect(out.qudes_netlist.instances.Q1).toEqual({ component: 'TransmonPocket', ports: [{ name: 'a', x: 0.1, y: 0 }] })
    expect(out.qudes_netlist.instances.B1.ports).toEqual([]) // not built yet: no pins
    expect(out.qudes_netlist.connections.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(out.qudes_netlist.connections[0]).not.toHaveProperty('params')
  })

  it('keeps only the chip shown: its instances, and connections with both ends on it', () => {
    const out = withNetlist({}, doc, built, (id) => id !== 'B1')
    expect(Object.keys(out.qudes_netlist.instances)).toEqual(['Q1', 'R1'])
    expect(out.qudes_netlist.connections.map((c) => c.id)).toEqual(['c1'])
  })
})
