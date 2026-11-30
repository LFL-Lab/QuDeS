import fs from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import GroundPatchesPanel from './GroundPatchesPanel.jsx'

// The fixes applied from Check ground, one row each: its id, what it is and what it fixed, and a bin.
describe('GroundPatchesPanel', () => {
  const doc = {
    tool: 'metal', name: 'd', chip: { size_x: 4, size_y: 4 }, instances: [], connections: [],
    ground_patches: [{ id: 'GP1', kind: 'cut', polygon: [[0, 0], [1, 0], [1, 1]], rule: 'G1', note: 'Remove sliver: metal 400 nm wide (at least 1 um), a long note that fills the row' }],
  }

  it('lists each patch with its id kept on one line, and the bin removes it', () => {
    const setDoc = vi.fn()
    render(<GroundPatchesPanel doc={doc} setDoc={setDoc} chipId={null} />)
    const id = screen.getByText('GP1')
    expect(id).toHaveClass('lgp-id')
    // the id does not shrink nor wrap beside a long note (jsdom does no layout: the rule itself is checked)
    const css = fs.readFileSync(path.join(__dirname, '..', 'pages', 'Layout.css'), 'utf8')
    const rule = css.match(/\.lgp-id\s*\{([^}]*)\}/)
    expect(rule?.[1]).toMatch(/white-space:\s*nowrap/)
    expect(rule?.[1]).toMatch(/flex:\s*none/)
    fireEvent.click(screen.getByRole('button', { name: 'Remove GP1' }))
    expect(setDoc).toHaveBeenCalledWith(expect.not.objectContaining({ ground_patches: expect.anything() }))
  })
})
