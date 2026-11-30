// The Simulate page (pages/Design.jsx) in Object mode: Ctrl / Shift-clicking a component that is already selected in
// the viewer takes it out of the selection everywhere - the viewer outline, the components list row and the inspector,
// which moves to the last component still selected (or closes when none is left).
// The viewer and the settings panel are stand-ins that record their props (as in Design.wiring.test.jsx).
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import designState, { DEFAULT_VISIBILITY } from '../state/designState.js'
import { makeResult } from '../test-utils/designFixtures.js'
import Design from './Design.jsx'

const api = vi.hoisted(() => ({
  design: { current: vi.fn(), listStates: vi.fn() },
  sim: {},
}))
vi.mock('../api/client.js', () => ({ api }))

const seen = vi.hoisted(() => ({ viewer: null }))
vi.mock('../components/DesignViewer.jsx', () => ({
  default: (p) => {
    seen.viewer = p
    return <div data-testid="viewer" data-mode={p.mode} />
  },
}))
vi.mock('../components/SimSettings.jsx', () => ({ default: () => <div data-testid="sim-settings" /> }))
vi.mock('../components/GdsImportDialog.jsx', () => ({ default: () => null }))

const viewer = () => seen.viewer
const row = (name) => document.querySelector(`.component-list .component-item[data-name="${name}"]`)
const click = (name, additive) => act(() => viewer().onSelect(name, additive))

beforeEach(() => {
  localStorage.clear()
  Object.assign(designState, {
    result: null, selected: null, selectedComps: [], selectedShapes: [], selectedPortObjs: [], mode: 'component',
    visibility: { ...DEFAULT_VISIBILITY }, simTab: 'model', simCollapsed: false,
  })
  api.design.current.mockResolvedValue(makeResult())
  api.design.listStates.mockResolvedValue([])
  seen.viewer = null
})
afterEach(() => vi.restoreAllMocks())

async function renderPage() {
  render(
    <MemoryRouter>
      <Design />
    </MemoryRouter>,
  )
  await screen.findByTestId('viewer')
}

describe('Ctrl-click in the viewer (Object mode)', () => {
  it('on a selected component removes it from the outline, the list and the inspector', async () => {
    await renderPage()
    click('Q1', false)
    click('TL', true)
    expect(viewer().selectedComponents).toEqual(['Q1', 'TL'])
    expect(screen.getByRole('heading', { name: 'TL' })).toBeInTheDocument()

    click('Q1', true) // toggles Q1 off
    expect(viewer().selectedComponents).toEqual(['TL'])
    expect(row('Q1')).not.toHaveClass('selected')
    expect(row('TL')).toHaveClass('selected')
    expect(screen.getByRole('heading', { name: 'TL' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Q1' })).toBeNull()
  })

  it('on the last one clicked moves the inspector to the one still selected; on the only one clears it', async () => {
    await renderPage()
    click('Q1', false)
    click('TL', true)
    click('TL', true) // toggles TL off
    expect(viewer().selectedComponents).toEqual(['Q1'])
    expect(row('TL')).not.toHaveClass('selected')
    expect(screen.getByRole('heading', { name: 'Q1' })).toBeInTheDocument()

    click('Q1', true) // and the only one left
    expect(viewer().selectedComponents).toEqual([])
    expect(row('Q1')).not.toHaveClass('selected')
    expect(screen.queryByRole('heading', { name: 'Q1' })).toBeNull()
  })
})
