import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout.jsx'
import designState from '../state/designState.js'
import { forgetThumbnails } from '../components/ComponentThumb.jsx'

// A palette entry of the Design tab: the component's picture next to its name (asked for by the key the library gave, for
// the tool in use), the name alone as the button's name, and a click still adds the component to the design.

const TOOLS = {
  gdsfactory: { label: 'gdsfactory', available: true, version: 'gdsfactory 9', note: null },
  gdswell: { label: 'gdswell', available: true, version: 'gdswell 1', note: null },
  metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal 0.8', note: null },
  devicelayout: { label: 'DeviceLayout.jl', available: false, version: null, note: 'Julia not found.' },
}
const LIBRARY = {
  components: [
    { name: 'straight', category: 'Waveguides', doc: 'A straight CPW.', params: [], thumb: 'aa11' },
    { name: 'broken_cell', category: 'Custom', doc: '', params: [], thumb: 'bb22' },
  ],
  route_params: [],
  warnings: [],
}
const PIC = { ok: true, key: 'aa11', view: [0, 0, 100, 20], metal: 'M0 0L100 0L100 20L0 20Z', gap: '' }

describe('Design palette entries', () => {
  let calls
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  beforeEach(() => {
    localStorage.clear()
    designState.result = null
    forgetThumbnails()
    calls = []
    globalThis.fetch = vi.fn(async (url, opts) => {
      const path = String(url).replace(/^\/api/, '')
      calls.push({ path, body: opts?.body ? JSON.parse(opts.body) : null })
      if (path.startsWith('/layout/tools')) return json(TOOLS)
      if (path.startsWith('/layout/library/')) return json({ ...LIBRARY, tool: path.split('/').pop() })
      if (path.startsWith('/layout/thumbnail/')) {
        return path.includes('broken_cell') ? json({ ok: false, key: 'bb22', error: 'TypeError: no default' }) : json(PIC)
      }
      if (path === '/layout/build') return json({ ok: true, design: { bounds: [-1, -1, 1, 1], chips: [], ground: [], shapes: [], components: [] }, instances: {}, errors: {}, connections: [], script: '' })
      return json({ detail: `unexpected ${path}` }, 404)
    })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('shows each component with its picture or a placeholder, and a click adds it', async () => {
    render(
      <MemoryRouter initialEntries={['/design']}>
        <Layout />
      </MemoryRouter>,
    )
    const library = await screen.findByRole('complementary', { name: 'Component library' })
    const entry = await within(library).findByRole('button', { name: 'straight' }, { timeout: 5000 })
    await waitFor(() => expect(entry.querySelector('[data-testid="component-thumb"] .ct-metal')).not.toBeNull())
    const thumbCalls = calls.filter((c) => c.path.startsWith('/layout/thumbnail/')).map((c) => c.path)
    const tool = calls.find((c) => c.path.startsWith('/layout/library/')).path.split('/').pop()
    expect(thumbCalls).toContain(`/layout/thumbnail/${tool}/straight?key=aa11`)

    const broken = within(library).getByRole('button', { name: 'broken_cell' })
    await waitFor(() => expect(broken.querySelector('[data-testid="component-thumb-placeholder"]')).not.toBeNull())

    fireEvent.click(entry)
    await waitFor(() => expect(calls.some((c) => c.path === '/layout/build' && c.body.doc.instances.some((i) => i.component === 'straight'))).toBe(true), { timeout: 3000 })
  })
})
