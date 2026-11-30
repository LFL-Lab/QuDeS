import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeshPanel, { mainLengthScope } from './MeshPanel.jsx'

// MeshPanel ("Fine mesh" rules, components/MeshPanel.jsx) - what a rule's own mesh length (the top entry of a metal or
// gap rule) still meshes once the rule is split. The build (mesh_rules.plan) cuts the metal / gap into pieces: the
// strips of its band inside the metal / gap (along its edges, each division at its own size) and, with cut lines, its
// regions - a region with a length of its own takes that. Everything else keeps the rule's length: the middle past the
// band, and the regions without their own length. So the top entry is not dead when a band or cut lines are set - it
// is the length of what is left - and the panel says so under it. When nothing is left for it (the band reaches the
// middle from both edges of the gap / metal, or every region has its own length) it says "not used" and is shown
// faded; it stays editable, since it applies again as soon as the band or the regions change.

const gap = (extra = {}) => ({
  id: 'g1', kind: 'gap', name: 'mesh1', label: 'Q1 · pocket', shapes: [['Q1', 'pocket']], length_um: 14,
  length_edited: false, feature_um: 28, ...extra,
})
const band = (...widths) => ({ metal_band: true, metal_band_steps: widths.map((w) => ({ width_um: w, mesh_um: w / 2 })) })
const regions = (...overridden) => ({
  cuts: [[[0, 0], [1, 1]]],
  pieces_preview: overridden.map((o, k) => ({ k, at: [k, 0], area_um2: 100, mesh_um: o ? 2 : 14, overridden: o, class_mesh_um: 14 })),
})

describe('mainLengthScope: what the rule length still meshes', () => {
  it('nothing split: no note - the length is for the whole gap or metal', () => {
    expect(mainLengthScope(gap())).toBeNull()
    expect(mainLengthScope(gap({ metal_band: false, metal_band_steps: [{ width_um: 1 }] }))).toBeNull() // band off
  })

  it('a band inside the gap: the length is for the middle past the band', () => {
    expect(mainLengthScope(gap(band(1)))).toEqual({ used: true, note: "used for the middle of the gap, past the band's 1 µm from each edge" })
  })

  it('the band depth is the sum of its divisions', () => {
    expect(mainLengthScope(gap(band(1, 2, 3))).note).toContain("band's 6 µm from each edge")
  })

  it('a band reaching the middle from both edges leaves nothing: not used', () => {
    const scope = mainLengthScope(gap(band(10, 4))) // 2 x 14 >= 28
    expect(scope.used).toBe(false)
    expect(scope.note).toBe('not used: the band inside the gap (14 µm from each edge) fills the 28 µm gap')
  })

  it('a metal rule speaks of the metal and its width', () => {
    const metal = { ...gap(band(5)), kind: 'metal', feature_um: 10 }
    expect(mainLengthScope(metal).note).toBe('not used: the band inside the metal (5 µm from each edge) fills the 10 µm width')
    expect(mainLengthScope({ ...metal, feature_um: 20 }).note).toBe("used for the middle of the metal, past the band's 5 µm from each edge")
  })

  it('cut lines: the length is for the regions without their own length', () => {
    expect(mainLengthScope(gap(regions(false, true, false))).note).toBe('used for the 2 of 3 regions without a length of their own')
    expect(mainLengthScope(gap(regions(true, false))).note).toBe('used for the 1 of 2 regions without a length of its own')
  })

  it('every region with its own length: not used', () => {
    expect(mainLengthScope(gap(regions(true, true)))).toEqual({ used: false, note: 'not used: every region has its own length' })
  })

  it('cut lines and a band: the middle past the band, in the regions without their own length', () => {
    expect(mainLengthScope(gap({ ...band(1), ...regions(false, true) })).note)
      .toBe("used for the middle of the gap, past the band's 1 µm from each edge, in the 1 of 2 regions without a length of its own")
  })

  it('a band that would fill the gap still leaves the length in use when a region has a band of its own (or none)', () => {
    expect(mainLengthScope(gap({ ...band(14), region_bands: [{ at: [0, 0], mode: 'off' }] })).used).toBe(true)
  })

  it('cut lines without regions computed yet count as no regions', () => {
    expect(mainLengthScope(gap({ cuts: [[[0, 0], [1, 1]]] }))).toBeNull()
  })
})

describe('the note in the panel', () => {
  const show = (rule) => render(<MeshPanel rules={[rule]} onChange={vi.fn()} onHighlight={vi.fn()} />)

  it('appears under the gap mesh length when a band is set', () => {
    show(gap(band(1)))
    expect(screen.getByTestId('mesh-scope')).toHaveTextContent("used for the middle of the gap, past the band's 1 µm from each edge")
    expect(screen.getByLabelText('Gap mesh length').closest('td')).not.toHaveClass('mesh-length-unused')
  })

  it('a length with nothing left is faded and says not used, but can still be edited', () => {
    show(gap(band(14)))
    expect(screen.getByTestId('mesh-scope')).toHaveTextContent(/^not used/)
    expect(screen.getByLabelText('Gap mesh length').closest('td')).toHaveClass('mesh-length-unused')
    expect(screen.getByRole('button', { name: 'Edit gap mesh length' })).toBeEnabled()
  })

  it('no note on a rule that is not split', () => {
    show(gap())
    expect(screen.queryByTestId('mesh-scope')).toBeNull()
  })

  it('a metal rule gets the same note; a subdivided one keeps "per part"', () => {
    const metal = { ...gap(band(2)), kind: 'metal', feature_um: 10, band: false }
    const { unmount } = show(metal)
    expect(screen.getByTestId('mesh-scope')).toHaveTextContent("used for the middle of the metal, past the band's 2 µm from each edge")
    unmount()
    show({ ...metal, subdivide: true, pieces: [{ min_width_um: 0, length_um: 1, length_edited: false }] })
    expect(screen.queryByTestId('mesh-scope')).toBeNull()
    expect(screen.getByText('per part ↓')).toBeInTheDocument()
  })
})
