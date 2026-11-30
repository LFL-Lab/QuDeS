import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ComponentThumb, { forgetThumbnails } from './ComponentThumb.jsx'

// The palette picture of a library component (ComponentThumb): asked for only once it scrolls into view, by the key the
// library gave; drawn as metal over cut-outs; a component that does not build (or a request that fails) is a neutral
// placeholder; one picture is asked for once per visit however often it is shown.

const PIC = { ok: true, key: 'k1', view: [0, 0, 100, 50], metal: 'M10 10L90 10L90 40L10 40Z', gap: 'M0 0L100 0L100 50L0 50Z' }

describe('ComponentThumb', () => {
  let calls
  let answer
  let observers

  beforeEach(() => {
    forgetThumbnails()
    calls = []
    answer = () => new Response(JSON.stringify(PIC), { status: 200, headers: { 'Content-Type': 'application/json' } })
    globalThis.fetch = vi.fn(async (url) => {
      calls.push(String(url))
      return answer()
    })
    observers = []
    globalThis.IntersectionObserver = class {
      constructor(cb) {
        this.cb = cb
        observers.push(this)
      }
      observe() {}
      disconnect() {
        this.gone = true
      }
    }
  })
  afterEach(() => {
    cleanup()
    delete globalThis.IntersectionObserver
    vi.restoreAllMocks()
  })

  const scrollIn = () => act(() => observers.filter((o) => !o.gone).forEach((o) => o.cb([{ isIntersecting: true }])))

  it('is asked for only when it scrolls into view, by the library key, and drawn metal over cut-outs', async () => {
    const { container } = render(<ComponentThumb tool="metal" name="TransmonPocket" thumbKey="k1" />)
    expect(calls).toEqual([])
    expect(container.querySelector('.component-thumb.loading')).not.toBeNull()
    scrollIn()
    const svg = await screen.findByTestId('component-thumb')
    expect(calls).toEqual(['/api/layout/thumbnail/metal/TransmonPocket?key=k1'])
    expect(svg.getAttribute('viewBox')).toBe('-4 -4 108 58')
    expect(svg.querySelector('.ct-metal').getAttribute('d')).toBe(PIC.metal)
    expect(svg.querySelector('.ct-gap').getAttribute('d')).toBe(PIC.gap)
    expect(container.querySelector('.component-thumb.on-ground')).not.toBeNull() // cut-outs: drawn on the ground color
  })

  it('a component that does not build shows the placeholder with the reason', async () => {
    answer = () => new Response(JSON.stringify({ ok: false, key: 'k1', error: 'ValueError: bad width' }), { status: 200 })
    const { container } = render(<ComponentThumb tool="gdswell" name="broken" thumbKey="k1" />)
    scrollIn()
    await screen.findByTestId('component-thumb-placeholder')
    expect(container.querySelector('.component-thumb').getAttribute('title')).toMatch(/bad width/)
  })

  it('a failed request is a placeholder too, and is asked again on the next visit', async () => {
    answer = () => new Response(JSON.stringify({ detail: 'engine stopped' }), { status: 502 })
    render(<ComponentThumb tool="gdsfactory" name="straight" thumbKey="k2" />)
    scrollIn()
    await screen.findByTestId('component-thumb-placeholder')
    cleanup()
    answer = () => new Response(JSON.stringify(PIC), { status: 200 })
    render(<ComponentThumb tool="gdsfactory" name="straight" thumbKey="k2" />)
    scrollIn()
    await screen.findByTestId('component-thumb')
    expect(calls).toHaveLength(2)
  })

  it('the same picture is asked for once, however often it is shown; a new key asks again', async () => {
    render(
      <>
        <ComponentThumb tool="metal" name="TransmonCross" thumbKey="k1" />
        <ComponentThumb tool="metal" name="TransmonCross" thumbKey="k1" />
      </>,
    )
    scrollIn()
    await waitFor(() => expect(screen.getAllByTestId('component-thumb')).toHaveLength(2))
    expect(calls).toHaveLength(1)
    cleanup()
    render(<ComponentThumb tool="metal" name="TransmonCross" thumbKey="k3" />) // its file changed
    scrollIn()
    await screen.findByTestId('component-thumb')
    expect(calls.at(-1)).toBe('/api/layout/thumbnail/metal/TransmonCross?key=k3')
  })
})
