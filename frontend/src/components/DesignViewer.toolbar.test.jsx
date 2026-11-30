// DesignViewer: the toolbar's icons, hover texts, "?" help dialog and Fine mesh
// button.
//
// Rules:
//  - Junction, Open to ground, Ports and the port sub-tools use custom SVG icons
//    (components/ToolIcons.jsx), each with data-testid "tool-icon-<name>".
//  - Hover texts (title) are short: a name and the key, e.g. "Junction (J)". The
//    accessible names (aria-label) are unchanged: tests and e2e select by them.
//  - The "?" button ("Tool help") opens a dialog listing every tool (text lives
//    in components/toolHelp.js). It closes with Esc, its close button, a click
//    outside, or the "?" again. While it is open the viewer shortcuts do nothing.
//  - "Fine-mesh selection" sits right after the Select tool. It is an action,
//    not a mode: enabled by fineMeshEnabled, spinner while fineMeshBusy, its
//    title is fineMeshHint when given, and a click calls onFineMesh().
//  - The Select dropdown has a 4th kind "Port" (key 4, mode 'portobj').
import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign } from '../test-utils/designFixtures.js'
import { installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'
import { TOOL_HELP } from './toolHelp.js'
import { isShapeMode } from '../utils/modes.js'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

const toolbar = () => screen.getByRole('toolbar', { name: 'Viewer tools' })
const iconIn = (name) => within(screen.getByRole('button', { name })).getByTestId
const help = () => screen.queryByRole('dialog', { name: 'Tool help' })

describe('custom icons', () => {
  it.each([
    ['Junctions', 'tool-icon-junction'],
    ['Open end', 'tool-icon-open-end'],
    ['Ports', 'tool-icon-port'],
    ['Fine-mesh selection', 'tool-icon-fine-mesh'],
  ])('the "%s" button shows its own icon (%s)', (name, id) => {
    renderViewer(makeDesign())
    expect(iconIn(name)(id)).toBeInTheDocument()
  })

  it('the Ports sub-tools show Lumped / Edge / Wave port icons', () => {
    renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    expect(iconIn('Lumped port')('tool-icon-lumped-port')).toBeInTheDocument()
    expect(iconIn('Lumped port from a metal edge')('tool-icon-edge-port')).toBeInTheDocument()
    expect(iconIn('Wave port')('tool-icon-wave-port')).toBeInTheDocument()
  })

  it('the select dropdown shows the Port icon for the Port kind', () => {
    renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    const items = screen.getAllByRole('menuitemradio')
    expect(within(items[3]).getByTestId('tool-icon-port-object')).toBeInTheDocument()
  })

  it('icons are 18 px in the toolbar, stroke with currentColor (themes) and hidden from screen readers', () => {
    renderViewer(makeDesign())
    const svg = iconIn('Junctions')('tool-icon-junction')
    expect(svg.getAttribute('width')).toBe('18')
    expect(svg.getAttribute('stroke')).toBe('currentColor')
    expect(svg.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('short hover texts', () => {
  it.each([
    ['Measure (hold Shift for horizontal/vertical)', 'Measure (M)'],
    ['Cut chip', 'Cut chip (C)'],
    ['Junctions', 'Junction (J)'],
    ['Open end', 'Open to ground (O)'],
    ['Ports', 'Ports (P)'],
    ['Select Object', 'Select Object (1)'],
    ['Tool help', 'Tool help'],
    ['Fine-mesh selection', 'Fine mesh'],
  ])('"%s" has the title "%s"', (name, title) => {
    renderViewer(makeDesign())
    expect(screen.getByRole('button', { name })).toHaveAttribute('title', title)
  })

  it('sub-tool titles are one to three words', () => {
    const v = renderViewer(makeDesign(), { mode: 'port' })
    const titles = (names) => names.map((n) => screen.getByRole('button', { name: n }).getAttribute('title'))
    expect(titles(['Lumped port', 'Lumped port from a metal edge', 'Wave port'])).toEqual([
      'Lumped port',
      'Port from edge',
      'Wave port',
    ])
    v.rerender({ mode: 'junction' })
    expect(titles(['Draw wire', 'Place junction point'])).toEqual(['Draw wire', 'Junction point'])
  })

  it('no toolbar button has a title longer than 40 characters except the Fine mesh hint', () => {
    renderViewer(makeDesign())
    for (const b of within(toolbar()).getAllByRole('button')) {
      expect((b.getAttribute('title') || '').length).toBeLessThanOrEqual(40)
    }
  })
})

describe('Tool help dialog', () => {
  it('is closed at first; the "?" button opens it and the dialog lists every tool with its text', () => {
    renderViewer(makeDesign())
    expect(help()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Tool help' }))
    const d = help()
    expect(d).toBeInTheDocument()
    expect(TOOL_HELP.length).toBeGreaterThanOrEqual(14)
    for (const t of TOOL_HELP) {
      const entry = within(d).getByTestId(`tool-help-${t.id}`)
      expect(entry).toHaveTextContent(t.name)
      expect(entry).toHaveTextContent(t.text.slice(0, 30))
      expect(entry.querySelector('svg')).not.toBeNull() // each entry shows its icon
    }
  })

  it('the junction help also describes the junction circuit tool', () => {
    renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Tool help' }))
    expect(within(help()).getByTestId('tool-help-junction')).toHaveTextContent(/junction circuit/i)
  })

  it('names the tools a new user looks for', () => {
    renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Tool help' }))
    const text = help().textContent
    for (const w of ['Junction', 'Open to ground', 'Ports', 'Lumped port', 'Wave port', 'Fine mesh', 'Measure', 'Cut chip', 'Gap', 'Metal', 'Object']) {
      expect(text).toContain(w)
    }
  })

  it('the workflow texts mention what to do next (junction wire -> point; open end -> Gap tool + Fine mesh)', () => {
    const byId = Object.fromEntries(TOOL_HELP.map((t) => [t.id, t.text]))
    expect(byId.junction).toMatch(/wire/i)
    expect(byId.junction).toMatch(/Lumped port/)
    expect(byId.junction).toMatch(/RLC/)
    expect(byId.open).toMatch(/Gap/)
    expect(byId.open).toMatch(/Fine mesh/)
    expect(byId['fine-mesh']).toMatch(/Model & GDS/)
  })

  it('closes with Esc (and Esc does not clear the selection or other state)', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Tool help' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(help()).toBeNull()
    expect(v.onEscape).not.toHaveBeenCalled()
  })

  it('closes with its close button, with the "?" button again, and with a click outside', () => {
    renderViewer(makeDesign())
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Tool help' }))
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Close tool help' }))
    expect(help()).toBeNull()
    open()
    open()
    expect(help()).toBeNull()
    open()
    fireEvent.pointerDown(help()) // inside: stays open
    expect(help()).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(help()).toBeNull()
  })

  it('while open, the viewer shortcuts do nothing; after closing they work again', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Tool help' }))
    fireEvent.keyDown(window, { key: 'm' })
    fireEvent.keyDown(window, { key: '4' })
    expect(v.onModeChange).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'm' })
    expect(v.onModeChange).toHaveBeenCalledWith('measure')
  })

  it('is a keyboard-focusable dialog that takes focus when opened, and the "?" button reports expanded', () => {
    renderViewer(makeDesign())
    const btn = screen.getByRole('button', { name: 'Tool help' })
    expect(btn).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-expanded', 'true')
    expect(document.activeElement).toBe(help())
  })

  it('the shortcuts work normally when the dialog was never opened', () => {
    const v = renderViewer(makeDesign())
    fireEvent.keyDown(window, { key: 'j' })
    expect(v.onModeChange).toHaveBeenCalledWith('junction')
  })
})

describe('Fine mesh button', () => {
  const btn = () => screen.getByRole('button', { name: 'Fine-mesh selection' })

  it('sits right after the Select tool and before Measure', () => {
    renderViewer(makeDesign())
    const names = within(toolbar()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))
    expect(names.slice(0, 5)).toEqual([
      'Select Object',
      'Choose what the select tool picks',
      'Fine-mesh selection',
      'Measure (hold Shift for horizontal/vertical)',
      'Cut chip',
    ])
    expect(names.at(-1)).toBe('Tool help')
  })

  it('is disabled unless fineMeshEnabled', () => {
    const v = renderViewer(makeDesign())
    expect(btn()).toBeDisabled()
    fireEvent.click(btn())
    expect(v.onFineMesh).not.toHaveBeenCalled()
    v.rerender({ fineMeshEnabled: true })
    expect(btn()).toBeEnabled()
  })

  it('a click calls onFineMesh once and does not change the tool (it is an action)', () => {
    const v = renderViewer(makeDesign(), { fineMeshEnabled: true })
    fireEvent.click(btn())
    expect(v.onFineMesh).toHaveBeenCalledTimes(1)
    expect(v.onModeChange).not.toHaveBeenCalled()
    expect(btn()).not.toHaveAttribute('aria-pressed')
  })

  it('while busy it is disabled and shows a spinner instead of the icon', () => {
    renderViewer(makeDesign(), { fineMeshEnabled: true, fineMeshBusy: true })
    expect(btn()).toBeDisabled()
    expect(within(btn()).queryByTestId('tool-icon-fine-mesh')).toBeNull()
    expect(btn().querySelector('.spin')).not.toBeNull()
  })

  it('its title is the hint when given, "Fine mesh" otherwise', () => {
    const v = renderViewer(makeDesign())
    expect(btn()).toHaveAttribute('title', 'Fine mesh')
    v.rerender({ fineMeshHint: 'Select metal, gaps or ports first' })
    expect(btn()).toHaveAttribute('title', 'Select metal, gaps or ports first')
  })
})

describe('Port select kind', () => {
  it('picking Port in the dropdown switches to mode portobj; the main button then reads "Select Port"', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    fireEvent.click(screen.getAllByRole('menuitemradio')[3])
    expect(v.onModeChange).toHaveBeenCalledWith('portobj')
    v.rerender({ mode: 'portobj' })
    expect(screen.getByRole('button', { name: 'Select Port' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('the Port dropdown entry shows its help text and key 4', () => {
    renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    const port = screen.getAllByRole('menuitemradio')[3]
    expect(port).toHaveTextContent('Wave / lumped ports and RLC boundaries')
    expect(port).toHaveTextContent('4')
  })

  it('the select main button remembers Port after another tool was used', () => {
    const v = renderViewer(makeDesign(), { mode: 'portobj' })
    v.rerender({ mode: 'measure' })
    fireEvent.click(screen.getByRole('button', { name: 'Select Port' }))
    expect(v.onModeChange).toHaveBeenCalledWith('portobj')
  })

  it('portobj is not a shape mode (metal / gap only)', () => {
    expect(isShapeMode('portobj')).toBe(false)
    expect(isShapeMode('metal')).toBe(true)
  })
})

describe('tools: a page that offers only some modes', () => {
  // The Modules pages only pick components and measure: their toolbar has nothing they cannot act on - no select
  // dropdown (Object is the only kind), no Fine mesh without a handler, no Cut / Junction / Open end / Port, and the
  // other modes' shortcut keys do nothing.
  it('shows only the listed modes and ignores the other shortcuts', () => {
    const v = renderViewer(makeDesign(), { tools: ['component', 'measure'], onFineMesh: undefined })
    const names = within(toolbar()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual(['Select Object', 'Measure (hold Shift for horizontal/vertical)', 'Tool help'])
    fireEvent.keyDown(window, { key: '2' }) // Metal
    fireEvent.keyDown(window, { key: 'j' }) // Junction
    expect(v.onModeChange).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'm' })
    expect(v.onModeChange).toHaveBeenCalledWith('measure')
  })

  it('keeps Fine mesh when the page handles it', () => {
    renderViewer(makeDesign(), { tools: ['component'] })
    expect(screen.getByRole('button', { name: 'Fine-mesh selection' })).toBeInTheDocument()
  })
})
