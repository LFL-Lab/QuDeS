import { describe, expect, it } from 'vitest'
import { categoryOf, lyrdbOf } from './lyrdb.js'

const M = (over = {}) => ({ rule: 'MET.W.1', name: 'MET.W.1 Metal minimum width', severity: 'error', class: 'M', kind: 'width', message: 'm', poly: [[0, 0], [2, 0], [2, 1], [0, 1]], edges: [], bbox: [0, 0, 2, 1], ...over })

describe('lyrdbOf', () => {
  it('writes one category per rule with dots turned into underscores, and one item per violation', () => {
    const xml = lyrdbOf({ deck: 'Example foundry', scale: 1, markers: [M(), M({ rule: 'MET.S.1', name: 'Metal space' })] }, { cell: 'CHIP' })
    expect(categoryOf('MET.W.1')).toBe('MET_W_1')
    expect(xml).toContain('<top-cell>CHIP</top-cell>')
    expect(xml).toContain('<name>MET_W_1</name><description>MET.W.1: MET.W.1 Metal minimum width</description>')
    expect(xml.match(/<item>/g)).toHaveLength(2)
    expect(xml).toContain('polygon: (0,0;2,0;2,1;0,1)')
  })

  it('writes um whatever the design unit was, and edge pairs as edge pairs', () => {
    const xml = lyrdbOf({ scale: 1e-3, markers: [M({ poly: [[0, 0], [0.002, 0], [0.002, 0.001]], edges: [[[0, 0], [0.002, 0]], [[0, 0.001], [0.002, 0.001]]] })] })
    expect(xml).toContain('edge-pair: (0,0;2,0)/(0,1;2,1)')
  })

  it('moves a shifted frame back: markers drawn at the design, written where the checked GDS has them', () => {
    const xml = lyrdbOf({ scale: 1e-3, offset: [25, 25], markers: [M({ poly: [[25, 25], [25.002, 25], [25.002, 25.001]], edges: [] })] })
    expect(xml).toContain('polygon: (0,0;2,0;2,1)')
  })

  it('can keep only the class M (requirement) violations and escapes text', () => {
    const markers = [M(), M({ rule: 'MET.A.2.REC', class: 'D' }), M({ rule: 'MET.X.1', class: null, name: 'a<b & "c"' }), M({ rule: 'MET.Y.1', class: 'D,R' })]
    const xml = lyrdbOf({ markers }, { classes: ['M'] })
    expect(xml.match(/<item>/g)).toHaveLength(2) // the class M rule and the rule without a class
    expect(xml).not.toContain('REC')
    expect(xml).toContain('a&lt;b &amp; &quot;c&quot;')
  })

  it('falls back on the bounding box when a marker has no outline', () => {
    expect(lyrdbOf({ markers: [M({ poly: [] })] })).toContain('polygon: (0,0;2,0;2,1;0,1)')
  })
})
