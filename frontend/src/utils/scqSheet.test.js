import { describe, expect, it } from 'vitest'
import { baseChannel, circuitVariables, couplingParams, couplingSides, defaultRange, operatorChoices, parseStates, valueRange } from './scqSheet.js'

// What the scqubits panels read off the backend's description of the sheet.

const INFO = {
  subsystems: [
    {
      id: 'Q1',
      operators: [
        { name: 'n_operator', label: 'n (charge)' },
        { name: 'cos_phi_operator', label: 'cos φ' },
      ],
    },
    { id: 'R1', operators: [{ name: 'a_plus_adag', label: 'a + a†' }] },
  ],
  couplings: [{ id: 'g1', a: 'Q1', b: 'R1' }],
}

describe('operators to choose from', () => {
  it("are those of one subsystem, or every subsystem's prefixed with its name for the whole system", () => {
    expect(operatorChoices(INFO.subsystems, INFO.subsystems[0])).toEqual([
      { value: 'n_operator', label: 'n (charge)' },
      { value: 'cos_phi_operator', label: 'cos φ' },
    ])
    expect(operatorChoices(INFO.subsystems, null).map((o) => o.value)).toEqual(['Q1:n_operator', 'Q1:cos_phi_operator', 'R1:a_plus_adag'])
    expect(operatorChoices(INFO.subsystems, null)[2].label).toBe('R1: a + a†')
  })
})

describe('a coupling', () => {
  it('knows the two subsystems it joins', () => {
    expect(couplingSides(INFO, 'g1')).toEqual({ a: INFO.subsystems[0], b: INFO.subsystems[1] })
    expect(couplingSides(INFO, 'g9')).toBeNull()
    expect(couplingSides(null, 'g1')).toBeNull()
  })

  it('shows the operator pickers instead of two text fields, and the expression fields only in the expression form', () => {
    const params = ['g', 'mode', 'op1', 'op2', 'add_hc', 'expr', 'ops1', 'ops2'].map((key) => ({ key }))
    expect(couplingParams(params, 'product').map((p) => p.key)).toEqual(['g', 'mode', 'add_hc'])
    expect(couplingParams(params, 'expression').map((p) => p.key)).toEqual(['g', 'mode', 'add_hc', 'expr', 'ops1', 'ops2'])
  })
})

describe('small readers', () => {
  it('reads a list of states', () => {
    expect(parseStates('0, 1;2  3')).toEqual([0, 1, 2, 3])
    expect(parseStates('')).toEqual([])
    expect(parseStates('a')).toEqual([NaN])
  })

  it('lists the variables of a circuit that can be drawn', () => {
    expect(circuitVariables({ var_categories: { periodic: [1], extended: [3, 2], free: [], frozen: [] } })).toEqual([
      { index: 1, kind: 'periodic' },
      { index: 2, kind: 'extended' },
      { index: 3, kind: 'extended' },
    ])
    expect(circuitVariables({})).toEqual([])
  })

  it('suggests a range from the parameter: one period of a flux or an offset charge, otherwise ±50 %', () => {
    expect(defaultRange({ unit: 'Φ0', value: 0 })).toMatchObject({ start: '-0.5', stop: '0.5' })
    expect(defaultRange({ unit: '2e', value: 0 })).toMatchObject({ start: '0', stop: '1' })
    expect(defaultRange({ unit: 'GHz', value: 10 })).toEqual({ start: '5', stop: '15', points: '41' })
    expect(defaultRange({ unit: 'GHz', value: -4 })).toMatchObject({ start: '-6', stop: '-2' })
    expect(defaultRange({ unit: 'GHz', value: 0 })).toMatchObject({ start: '-1', stop: '1' })
    expect(defaultRange(undefined).start).toBe('')
  })

  it("maps a circuit's per-branch noise channel to its catalog entry", () => {
    expect(baseChannel('t1_capacitive0')).toBe('t1_capacitive')
    expect(baseChannel('tphi_1_over_f_flux1')).toBe('tphi_1_over_f_flux')
    expect(baseChannel('t1_capacitive')).toBe('t1_capacitive')
    expect(baseChannel('tphi_1_over_f_cc3')).toBe('tphi_1_over_f_cc') // the flux qubit's junction channels share the parameters of the overall one
  })

  it('finds the range of a map, symmetric around zero for a signed quantity, ignoring missing cells', () => {
    expect(valueRange([[1, 2], [null, 5]])).toEqual([1, 5])
    expect(valueRange([[-2, 1]], true)).toEqual([-2, 2])
    expect(valueRange([[3, 3]])).toEqual([2, 4])
    expect(valueRange([[null, NaN]])).toBeNull()
  })
})
