import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeshPanel from './MeshPanel.jsx'

// MeshPanel ("Fine mesh" rules, components/MeshPanel.jsx) - the automatic-gradient settings and a few interactions
// that MeshPanel.test.jsx / MeshPanel.more.test.jsx leave out.
//
// A rule can have a band of finer mesh in the ground beyond its gap edges (band_*) and a band inside the metal
// (metal_band_*). Either band is a list of divisions set by hand, or an automatic gradient
// { profile, min_um, max_um, divisions, elements } from which the divisions follow. Number boxes commit on blur and
// only good numbers (> 0) that differ from the stored value; the divisions count is clamped to 1 - 20 and the
// elements across each division to 1 - 10. A box shows the stored value again when that changes from outside.
// "Connect smoothly" at a join changes only the rule on the other side of that join: a metal rule with a band whose
// shapes include the join's neighbor and which has a join near the same point - gap and port rules, rules without
// a band, rules of other components and rules with no join there are left as they are.

const RULE = {
  id: 'm1', name: 'mesh1', label: 'Q1', shapes: [['Q1', 'cross']], length_um: 10, length_edited: false,
  feature_um: 20, band: true, band_um: 10, band_mesh_um: null,
}
const AUTO = { profile: 'linear', min_um: 1, max_um: 3, divisions: 3, elements: 2 }
const commit = (el, value) => {
  fireEvent.change(el, { target: { value } })
  fireEvent.blur(el)
}
function renderRules(rules, props = {}) {
  const onChange = vi.fn()
  const onHighlight = vi.fn()
  const view = render(<MeshPanel rules={rules} onChange={onChange} onHighlight={onHighlight} {...props} />)
  return { onChange, onHighlight, ...view }
}
const last = (onChange) => onChange.mock.calls.at(-1)[0][0]

describe('the ground band as an automatic gradient', () => {
  it('min and max mesh size and elements across are sent into band_auto', () => {
    const { onChange } = renderRules([{ ...RULE, band_auto: AUTO }])
    commit(screen.getByLabelText('Band min mesh size'), '0.5')
    expect(last(onChange).band_auto).toEqual({ ...AUTO, min_um: 0.5 })
    commit(screen.getByLabelText('Band max mesh size'), '4')
    expect(last(onChange).band_auto).toEqual({ ...AUTO, max_um: 4 })
    commit(screen.getByLabelText('Band elements across'), '25')
    expect(last(onChange).band_auto).toEqual({ ...AUTO, elements: 10 }) // at most 10
  })

  it('the divisions count is rounded and clamped to 1 - 20', () => {
    const { onChange } = renderRules([{ ...RULE, band_auto: AUTO }])
    commit(screen.getByLabelText('Band divisions'), '4.6')
    expect(last(onChange).band_auto.divisions).toBe(5)
    commit(screen.getByLabelText('Band divisions'), '99')
    expect(last(onChange).band_auto.divisions).toBe(20)
  })

  it('zero, negative or unchanged values are not sent and the box shows the stored value again', () => {
    const { onChange } = renderRules([{ ...RULE, band_auto: AUTO }])
    const min = screen.getByLabelText('Band min mesh size')
    commit(min, '0')
    commit(min, '-2')
    commit(min, '1')
    expect(onChange).not.toHaveBeenCalled()
    expect(min).toHaveValue(1)
  })

  it('a box follows a value changed from outside (undo, a proposal from the backend)', () => {
    const { rerender, onChange, onHighlight } = renderRules([{ ...RULE, band_auto: AUTO }])
    rerender(<MeshPanel rules={[{ ...RULE, band_auto: { ...AUTO, min_um: 0.25 } }]} onChange={onChange} onHighlight={onHighlight} />)
    expect(screen.getByLabelText('Band min mesh size')).toHaveValue(0.25)
  })
})

describe('the band inside the metal as an automatic gradient', () => {
  const METAL = { ...RULE, metal_band: true, metal_band_auto: AUTO }

  it('min / max mesh size, divisions (clamped 1 - 20) and elements across (clamped 1 - 10) go into metal_band_auto', () => {
    const { onChange } = renderRules([METAL])
    commit(screen.getByLabelText('Metal band min mesh size'), '0.5')
    expect(last(onChange).metal_band_auto).toEqual({ ...AUTO, min_um: 0.5 })
    commit(screen.getByLabelText('Metal band max mesh size'), '5')
    expect(last(onChange).metal_band_auto).toEqual({ ...AUTO, max_um: 5 })
    commit(screen.getByLabelText('Metal band divisions'), '50')
    expect(last(onChange).metal_band_auto).toEqual({ ...AUTO, divisions: 20 })
    commit(screen.getByLabelText('Metal band elements across'), '0.4') // rounds to 0 -> at least 1
    expect(last(onChange).metal_band_auto).toEqual({ ...AUTO, elements: 1 })
  })

  it('manual divisions: the count adds divisions as wide as the last (lengths automatic) or drops the outer ones', () => {
    const steps = [
      { width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 },
      { width_um: 10, mesh_um: 3, mesh_edited: true, from_um: 5, to_um: 15 },
    ]
    const { onChange } = renderRules([{ ...RULE, metal_band: true, metal_band_steps: steps }])
    commit(screen.getByLabelText('Metal band divisions'), '3')
    // the new one has an automatic length: half the distance from the edge to its far side (25 / 2)
    expect(last(onChange).metal_band_steps.map((s) => [s.width_um, s.mesh_um, s.mesh_edited, s.from_um, s.to_um])).toEqual([[5, 1, true, 0, 5], [10, 3, true, 5, 15], [10, 12.5, false, 15, 25]])
    commit(screen.getByLabelText('Metal band divisions'), '1')
    expect(last(onChange).metal_band_steps.map((s) => s.width_um)).toEqual([5])
  })

  it('hovering the band row highlights the band (rule id + "<") only while it is on; leaving clears it', () => {
    const { onHighlight } = renderRules([METAL])
    const row = document.querySelector('[data-tour="mesh-metal-band"]')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('m1<')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
  })

  it('with the band off, hovering its row highlights nothing', () => {
    const { onHighlight } = renderRules([{ ...RULE, metal_band: false }])
    fireEvent.mouseEnter(document.querySelector('[data-tour="mesh-metal-band"]'))
    expect(onHighlight).not.toHaveBeenCalledWith('m1<')
  })
})

describe('leaving a row clears the viewer highlight', () => {
  it('a width-class piece row and a band division row', () => {
    const pieces = [
      { min_width_um: 0, length_um: 5, length_edited: false, feature_um: 10 },
      { min_width_um: 40, length_um: 20, length_edited: false },
    ]
    const steps = [
      { width_um: 10, mesh_um: 5, mesh_edited: false, from_um: 0, to_um: 10 },
      { width_um: 20, mesh_um: 15, mesh_edited: false, from_um: 10, to_um: 30 },
    ]
    const { onHighlight } = renderRules([{ ...RULE, subdivide: true, pieces, band_steps: steps }])
    const piece = screen.getByText(/narrowest metal/).closest('tr')
    fireEvent.mouseEnter(piece)
    expect(onHighlight).toHaveBeenLastCalledWith('m1#0')
    fireEvent.mouseLeave(piece)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
    const division = screen.getByLabelText('Division 2 width').closest('tr')
    fireEvent.mouseEnter(division)
    expect(onHighlight).toHaveBeenLastCalledWith('m1>1')
    fireEvent.mouseLeave(division)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
  })

  it('a cut-region row', () => {
    const sq = [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]]
    const region = { polygons: [sq], mesh_um: 4, k: 0, at: [0.5, 0.5], overridden: false, override: null, class_mesh_um: 4, area_um2: 1000 }
    const { onHighlight } = renderRules([{ ...RULE, cuts: [[[0, 0], [1, 0]]], overrides: [], pieces_preview: [region] }])
    const row = screen.getByText(/region 1/).closest('tr')
    fireEvent.mouseEnter(row)
    expect(onHighlight).toHaveBeenLastCalledWith('m1@0')
    fireEvent.mouseLeave(row)
    expect(onHighlight).toHaveBeenLastCalledWith(null)
  })
})

describe('a cut region with its own band inside the metal', () => {
  it('its divisions are edited on the region\'s own entry, not on the rule', () => {
    const sq = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
    const regions = [
      { polygons: [sq(-0.05, -0.05, 0, 0.05)], mesh_um: 4, k: 0, at: [-0.025, 0], overridden: false, override: null, class_mesh_um: 4, area_um2: 5000 },
      { polygons: [sq(0, -0.05, 0.05, 0.05)], mesh_um: 4, k: 0, at: [0.025, 0], overridden: false, override: null, class_mesh_um: 4, area_um2: 5000 },
    ]
    const own = { at: [0.03, 0.01], mode: 'own', metal_band_auto: null, metal_band_steps: [{ width_um: 10, mesh_um: 2, mesh_edited: true, from_um: 0, to_um: 10 }] }
    const rule = { ...RULE, metal_band: true, metal_band_steps: [{ width_um: 5, mesh_um: 1, mesh_edited: true, from_um: 0, to_um: 5 }],
      cuts: [[[0, -0.1], [0, 0.1]]], overrides: [], pieces_preview: regions, region_bands: [own] }
    const { onChange } = renderRules([rule])
    commit(screen.getByLabelText('Region 2 division 1 width'), '12')
    const out = last(onChange)
    expect(out.region_bands[0].metal_band_steps.map((s) => [s.width_um, s.from_um, s.to_um])).toEqual([[12, 0, 12]])
    expect(out.metal_band_steps.map((s) => s.width_um)).toEqual([5]) // the rule's own band is untouched
  })
})

describe('Connect smoothly changes only the matching rule on the other side', () => {
  it('gap / port rules, rules without a band, of other components or with no join there are left alone', () => {
    const join = { at: [0, 0.5], line: [[-0.005, 0.5], [0.005, 0.5]], extend_um: 0, own: false, neighbors: ['CPW'] }
    const lp = { ...RULE, id: 'm1', name: 'mesh1', label: 'LP', shapes: [['LP', 'taper']], band_joins: [join] }
    const farJoin = { at: [3, 3], line: [[3, 3], [3.01, 3]], extend_um: 0, own: false, neighbors: ['LP'] }
    const gap = { ...RULE, id: 'g', name: 'gap', kind: 'gap', shapes: [['CPW', 'cut']], band_joins: [] }
    const noBand = { ...RULE, id: 'n', name: 'noband', shapes: [['CPW', 'a']], band: false }
    const other = { ...RULE, id: 'o', name: 'other', shapes: [['Q9', 'a']] }
    const far = { ...RULE, id: 'f', name: 'far', shapes: [['CPW', 'b']], band_joins: [farJoin] }
    const rules = [lp, gap, noBand, other, far]
    const { onChange } = renderRules(rules)
    fireEvent.click(screen.getAllByRole('button', { name: 'Connect smoothly' })[0]) // LP's join (the far rule has one too)
    const out = onChange.mock.calls.at(-1)[0]
    expect(out[0].band_extends).toEqual([{ at: [0, 0.5], extend_um: 0, merge: true }])
    expect(out.slice(1)).toEqual(rules.slice(1)) // the same objects: nothing else changed
    for (let i = 1; i < rules.length; i += 1) expect(out[i]).toBe(rules[i])
  })
})
