import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useThemeChange } from './useThemeChange.js'
import MeshViewer from '../components/MeshViewer.jsx'

// useThemeChange: a number that changes when the light / dark toggle sets data-theme on <html> (or the system color
// scheme changes), so a <canvas> that takes its colors from the CSS draws again when the theme switches (the Results
// mesh view and the GDS 4 Fab canvas).

afterEach(() => {
  document.documentElement.removeAttribute('data-theme')
  vi.restoreAllMocks()
})

function Probe({ seen }) {
  seen.push(useThemeChange())
  return null
}

describe('useThemeChange', () => {
  it('changes when data-theme on <html> does, not on other attributes', async () => {
    const seen = []
    render(<Probe seen={seen} />)
    const before = seen.at(-1)
    await act(async () => document.documentElement.setAttribute('data-theme', 'dark'))
    const after = seen.at(-1)
    expect(after).not.toBe(before)
    await act(async () => document.documentElement.setAttribute('lang', 'en'))
    expect(seen.at(-1)).toBe(after)
  })

  it('the mesh view draws again when the theme switches', async () => {
    const fills = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      scale() {}, fillRect() { fills.push(this.fillStyle) }, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      closePath() {}, fill() {}, set fillStyle(v) { this._f = v }, get fillStyle() { return this._f },
    })
    render(<MeshViewer objects={[]} />)
    const draws = fills.length
    await act(async () => document.documentElement.setAttribute('data-theme', 'light'))
    expect(fills.length).toBeGreaterThan(draws)
  })
})
