import { describe, expect, it } from 'vitest'
import { round4, roundNm } from './round.js'

describe('rounding a position (mm)', () => {
  it('round4 keeps a tenth of a micrometer', () => {
    expect(round4(1.23456)).toBe(1.2346)
  })

  it('roundNm keeps a nanometer: a length set to 0 is not left a few hundredths of a micrometer over', () => {
    expect(roundNm(0.10002)).toBe(0.10002) // 0.02 um: kept, where round4 leaves 0.1
    expect(roundNm(0.1234564)).toBe(0.123456) // to the nearest 1 nm (1e-6 mm)
    expect(roundNm(0.1234566)).toBe(0.123457)
    expect(Object.is(roundNm(-1e-9), 0)).toBe(true) // no negative zero
  })

  it("roundNm follows a finer GDS unit, such as an imported half-nanometer design's", () => {
    expect(roundNm(0.1234567, 0.0005)).toBe(0.1234565) // to the nearest 0.5 nm (5e-7 mm)
    expect(roundNm(0.1234568, 0.0005)).toBe(0.123457)
    expect(roundNm(0.1234564, 0.001)).toBe(0.123456)
  })
})
