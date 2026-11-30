import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import PortsPanel from './PortsPanel.jsx'

// PortsPanel has NO mesh controls. Fine meshing of ports (lumped and wave) is a
// 'port' rule in the Fine mesh list (MeshPanel.*.test.jsx: length, "Mesh only
// around the CPW", window margins; viewer: Port mode + the Fine mesh button).
// So a Ports row has no fine-mesh checkbox, no mesh length (Edit / Reset) and no
// window margins, whatever mesh fields a saved port carries, and the
// table has 7 columns: Name, Type, Size, Renormalize, De-embed, Integration
// line, delete.

const LUMPED = { id: 'l1', name: 'P1', kind: 'lumped', method: 'line', width_um: 10, impedance_ohm: 50,
  renormalize: true, deembed: false, line: [[0, 0], [0.02, 0]] }
const WAVE = { id: 'w1', name: 'P3', kind: 'wave', width_um: 176, height_um: 176, impedance_ohm: 50,
  renormalize: true, deembed: true, deembed_um: 0, line: [[-0.5, 0.005], [-0.5, 0.011]], line_user: null }

const mesh = () => screen.queryAllByLabelText(/mesh/i)

describe('PortsPanel: no mesh controls', () => {
  it.each([['lumped', LUMPED], ['wave', WAVE]])('a %s port row has no fine-mesh switch, length or window controls', (_k, port) => {
    render(<PortsPanel ports={[port]} onChange={() => {}} onHighlight={() => {}} />)
    expect(mesh()).toHaveLength(0)
    expect(screen.queryByText(/around CPW|natural \(Ansys\)|line ÷ 2/)).toBeNull()
    expect(screen.queryByRole('button', { name: /mesh length/i })).toBeNull()
  })

  it('mesh_* fields on a saved port are ignored (no controls appear)', () => {
    const withMesh = { ...WAVE, mesh_on: true, mesh_um: 3, mesh_local: true, mesh_left_um: 6, mesh_window: [[0, 0], [0, 1]] }
    render(<PortsPanel ports={[withMesh]} onChange={() => {}} onHighlight={() => {}} />)
    expect(mesh()).toHaveLength(0)
  })

  it('the header has no Mesh column; the table has 7 columns and the error row spans 7', () => {
    render(<PortsPanel ports={[{ ...LUMPED, error: 'The line does not touch ground.' }]} onChange={() => {}} onHighlight={() => {}} />)
    const heads = screen.getAllByRole('columnheader')
    expect(heads).toHaveLength(7)
    expect(heads.some((h) => /mesh/i.test(h.textContent))).toBe(false)
    expect(screen.getByText(/P1: The line does not touch ground\./).closest('td')).toHaveAttribute('colspan', '7')
  })
})
