import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MeshPanel from './MeshPanel.jsx'

// MeshPanel ("Fine mesh" rules, components/MeshPanel.jsx) - Delete all: one button in the panel's header removes every
// fine-mesh rule at once. It asks first (naming how many rules go; the design's Undo brings them back, since the rules
// are saved through the undoable /api/design/mesh-rules edit), and is disabled when there are no rules or the panel is
// busy. Before the rules go, the panel lets go of everything that pointed at one of them: the pinned (selected) rule,
// the highlight, and a viewer mode working on a rule - drawing cut lines or picking band edges - is switched off.

const rule = (id, extra = {}) => ({
  id, name: id, label: 'Q1', shapes: [['Q1', 'cross']], length_um: 10, length_edited: false, feature_um: 20, ...extra,
})
const RULES = [rule('mesh1'), rule('mesh2', { kind: 'gap' }), rule('mesh3', { kind: 'port' })]

function renderPanel(props = {}) {
  const handlers = {
    onChange: vi.fn(), onHighlight: vi.fn(), onSelect: vi.fn(), onToggleCut: vi.fn(), onTogglePickEdges: vi.fn(),
  }
  render(<MeshPanel rules={RULES} {...handlers} {...props} />)
  return handlers
}
const button = () => screen.getByRole('button', { name: 'Delete all' })

afterEach(() => vi.restoreAllMocks())

describe('Delete all fine-mesh rules', () => {
  it('asks first, naming how many rules go, then saves an empty rule list', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { onChange } = renderPanel()
    fireEvent.click(button())
    expect(confirm).toHaveBeenCalledWith('Delete all 3 fine-mesh rules? Undo brings them back.')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith([])
  })

  it('a single rule is named in the singular', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderPanel({ rules: [rule('mesh1')] })
    fireEvent.click(button())
    expect(confirm).toHaveBeenCalledWith('Delete all 1 fine-mesh rule? Undo brings them back.')
  })

  it('answering No keeps every rule and changes nothing', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const h = renderPanel({ selected: 'mesh1', cutting: 'mesh1' })
    fireEvent.click(button())
    for (const f of Object.values(h)) expect(f).not.toHaveBeenCalled()
  })

  it('lets go of the pinned rule and the highlight', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { onSelect, onHighlight } = renderPanel({ selected: 'mesh2', highlight: 'mesh2' })
    fireEvent.click(button())
    expect(onSelect).toHaveBeenCalledWith(null)
    expect(onHighlight).toHaveBeenCalledWith(null)
  })

  it('switches off drawing cut lines or picking band edges on a rule that goes away', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { onToggleCut, onTogglePickEdges } = renderPanel({ cutting: 'mesh1', pickingEdges: 'mesh2' })
    fireEvent.click(button())
    expect(onToggleCut).toHaveBeenCalledWith('mesh1')
    expect(onTogglePickEdges).toHaveBeenCalledWith('mesh2')
  })

  it('leaves the viewer mode alone when no rule is being cut or edge-picked', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { onToggleCut, onTogglePickEdges } = renderPanel()
    fireEvent.click(button())
    expect(onToggleCut).not.toHaveBeenCalled()
    expect(onTogglePickEdges).not.toHaveBeenCalled()
  })

  it('is disabled with no rules, and says why', () => {
    renderPanel({ rules: [] })
    expect(button()).toBeDisabled()
    expect(button()).toHaveAttribute('title', 'No fine-mesh rules to delete')
  })

  it('is disabled while a save is in progress', () => {
    renderPanel({ busy: true })
    expect(button()).toBeDisabled()
  })
})
