// The 2D cuts drawn (xsecView.js): the picked cut's lines for the viewer, the window a cut is drawn over and a round
// scale bar.
import { describe, expect, it } from 'vitest'
import { cutWindow, pickedCutOverlay, scaleBar } from './xsecView.js'

const view = {
  traces: [{ x_um: 0, w_um: 12, g_um: 7 }, { x_um: 40, w_um: 12, g_um: 7 }],
  metal: [{ conductor: 0, face: 0, x0_um: -511, x1_um: -13 }, { conductor: 1, face: 0, x0_um: -6, x1_um: 6 },
    { conductor: 0, face: 1, x0_um: -511, x1_um: 551 }],
}

describe('xsecView', () => {
  it('lights up the picked cut line as a ring there and back', () => {
    expect(pickedCutOverlay({ lines: [[0, 1, 2, 3]] })).toEqual([{ polygons: [[[[0, 1], [2, 3], [0, 1]]]], tone: 'main' }])
    expect(pickedCutOverlay(null)).toBeNull()
  })

  it('frames the traces and their gaps with one CPW width more, or the whole cut', () => {
    expect(cutWindow(view)).toEqual([-13 - 26, 53 + 26])
    expect(cutWindow(view, true)).toEqual([-511, 551])
  })

  it('picks a round scale bar', () => {
    expect(scaleBar(106)).toBe(20)
    expect(scaleBar(1062)).toBe(200)
    expect(scaleBar(7)).toBe(1)
  })
})
