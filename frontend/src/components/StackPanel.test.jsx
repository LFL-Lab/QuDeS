import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import StackPanel, { ChipGap } from './StackPanel.jsx'
import { PART_STATE, applyStackParts, placeDefaults } from '../utils/stackDoc.js'
import { setBumpRules } from '../utils/bumpRules.js'
import { bumpRulesOf, setFoundries } from '../utils/foundry.js'

// The "Chip stack" panel of the Design tab (components/StackPanel.jsx), on its own. The page (Layout.jsx) owns the
// document and hands the panel:
//   doc / setDoc(doc, mergeKey?)  - the design document; every edit goes through the pure helpers of utils/stackDoc.js
//                                    (setChipCount, applyPreset, addChip, updateChip, moveChip, removeChip, ...);
//   activeId / onActive            - the chip being designed on the canvas;
//   place / onPlace                - what the canvas puts down next: { kind: bump|hardstop|hole, on, size, shape,
//                                    pitchX, pitchY, margin, clearance } in mm (the panel shows µm);
//   placing / onPlacing            - 'single' (one per click), 'area' (a grid over a dragged rectangle) or null;
//   onFillChip                     - a grid over the whole chip now;
//   selection / onSelection        - the Set of selected bump / hardstop / hole ids.
// The panel's rules:
//   - the foundry decides how the stack is chosen: a foundry profile with presets offers preset stacks (single, flip
//     chip); no foundry (the default) offers a number of chips (1 - 8). Shrinking the stack or restarting a preset asks first when components
//     would move or go;
//   - each chip of a stack (top first) has a name, material, size, thickness, offset, which face looks down, its
//     heights, buttons to move it up / down / remove it, and between two chips the gap (µm);
//   - number boxes keep what is typed but store only good numbers (finite and not below their minimum);
//   - one selected marker gets its own property box; Delete / Clear / Select all act on the selection;
//   - every size is the user's (none built in): a size not set is an empty box marked as one to set, and what needs it
//     (placing, Add a chip) waits for it, saying what is missing.
// Illustrative sizes: substrates 0.5 mm, a 12 µm gap, 25 µm round bumps on 34 µm UBM squares, a 120 µm hardstop clearance.
// Tests with the whole page (canvas, build, 3D view) are in pages/Layout.stack.test.jsx.
// A made-up foundry profile ("example") stands in for a foundry: its presets and its bump rules (25 µm gap, 250 µm corner zones).
const EXAMPLE = {
  id: 'example',
  label: 'Example',
  chip: { size_x: 6, size_y: 6 },
  presets: {
    single: [{ size_x: 6, size_y: 6, thickness: 0.5 }],
    flip: [{ size_x: 6, size_y: 6, thickness: 0.5 }, { size_x: 5, size_y: 5, thickness: 0.5 }],
  },
  bump_rules: { min_gap_um: 25, corner_zone_um: 250 },
}

const chip = (id, over = {}) => ({ id, name: '', size_x: 5, size_y: 3, thickness: 0.5, material: 'silicon', flipped: false, dx: 0, dy: 0, gap: 0, ...over })
const singleDoc = (over = {}) => ({ tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 3 }, instances: [], connections: [], ...over })
const flipDoc = (over = {}) => ({
  ...singleDoc(),
  bump_pads: { middle: 0.034 },
  hardstop_clearance: 0.12,
  stack: [chip('chip1'), chip('chip2', { size_x: 4, size_y: 2.4, flipped: true, gap: 0.012, dx: 0.5 })],
  instances: [
    { id: 'Q1', component: 'x', params: {}, x: 0, y: 0, chip: 'chip1' },
    { id: 'T1', component: 'x', params: {}, x: 0, y: 0, chip: 'chip2' },
  ],
  ...over,
})

let state // the latest values the harness holds
let spies
function Harness({ initialDoc, initialPlace, initialPlacing = null, initialSelection = new Set(), initialActive = 'chip1', ...more }) {
  const [doc, setDocState] = useState(initialDoc)
  const [place, setPlace] = useState(initialPlace)
  const [placing, setPlacing] = useState(initialPlacing)
  const [selection, setSelection] = useState(initialSelection)
  const [active, setActive] = useState(initialActive)
  state = { doc, place, placing, selection, active }
  return (
    <StackPanel
      doc={doc}
      setDoc={(d, key) => {
        spies.setDoc(d, key)
        setDocState(d)
      }}
      activeId={active}
      onActive={(id) => {
        spies.onActive(id)
        setActive(id)
      }}
      place={place}
      onPlace={setPlace}
      placing={placing}
      onPlacing={setPlacing}
      onFillChip={spies.onFillChip}
      selection={selection}
      onSelection={setSelection}
      {...more}
    />
  )
}

const bumpPlace = (on = 'chip1') => ({ kind: 'bump', on, ...placeDefaults('bump') })
// a bump with every size typed: 25 µm round, a grid 300 µm apart, 100 µm from the edge, 20 µm from the structures
const typedBump = (on = 'chip1') => ({ kind: 'bump', on, size: 0.025, shape: 'round', pitchX: 0.3, pitchY: 0.3, margin: 0.1, clearance: 0.02 })
const holePlace = () => ({ kind: 'hole', on: null, ...placeDefaults('hole') })
const renderPanel = (props) => render(<Harness initialPlace={bumpPlace()} {...props} />)

beforeEach(() => {
  spies = { setDoc: vi.fn(), onActive: vi.fn(), onFillChip: vi.fn() }
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  setFoundries([EXAMPLE])
  setBumpRules(bumpRulesOf('example'))
  applyStackParts({ bump: {}, hardstop: {} }) // no IndiumBump / HardStop drawn
})
afterEach(() => {
  vi.restoreAllMocks()
  setFoundries([])
  setBumpRules({})
})

describe('choosing the stack', () => {
  it('a foundry with presets offers them; a single chip shows only flux holes', () => {
    renderPanel({ initialDoc: singleDoc({ foundry: 'example' }), initialPlace: holePlace() })
    const sel = screen.getByRole('combobox', { name: 'Stack preset' })
    expect(within(sel).getAllByRole('option').map((o) => o.textContent)).toEqual(['Single chip', 'Flip chip (2 chips)'])
    expect(sel).toHaveValue('single')
    expect(screen.getByRole('heading', { name: 'Flux holes' })).toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: 'What to place' })).toBeNull()
    expect(screen.queryByRole('list', { name: /Chips, top of the stack first/ })).toBeNull()
    expect(screen.getByLabelText('Counts')).toHaveTextContent(/^0 flux holes$/)
  })

  it('picking Flip chip makes the foundry\'s two-chip stack (its sizes and thicknesses) without asking when there are no components', () => {
    renderPanel({ initialDoc: singleDoc({ foundry: 'example' }), initialPlace: holePlace() })
    fireEvent.change(screen.getByRole('combobox', { name: 'Stack preset' }), { target: { value: 'flip' } })
    expect(window.confirm).not.toHaveBeenCalled()
    expect(state.doc.stack.map((c) => [c.id, c.size_x, c.size_y, c.thickness, c.flipped])).toEqual([
      ['chip1', 6, 6, 0.5, false],
      ['chip2', 5, 5, 0.5, true],
    ])
    expect(spies.onActive).toHaveBeenCalledWith(null)
    expect(state.selection.size).toBe(0)
  })

  it('restarting a stack that has components asks first; No keeps the stack', () => {
    window.confirm.mockReturnValue(false)
    renderPanel({ initialDoc: flipDoc({ foundry: 'example' }) })
    fireEvent.change(screen.getByRole('combobox', { name: 'Stack preset' }), { target: { value: 'single' } })
    expect(window.confirm).toHaveBeenCalledWith('Start the stack again? Every component goes back to the bottom chip and the bumps are removed.')
    expect(spies.setDoc).not.toHaveBeenCalled()
  })

  it('a stack that is no preset shows "Your own stack (n chips)" as a disabled choice', () => {
    renderPanel({ initialDoc: flipDoc({ foundry: 'example', stack: [chip('chip1'), chip('chip2', { gap: 0.012 }), chip('chip3', { flipped: true, gap: 0.012 })] }) })
    const own = screen.getByRole('option', { name: 'Your own stack (3 chips)' })
    expect(own).toBeDisabled()
  })

  describe('no foundry: a number of chips', () => {
    it('shows the count (1 for a single chip) and grows the stack, each new chip flipped from the one under it', () => {
      renderPanel({ initialDoc: singleDoc({ foundry: 'none' }), initialPlace: holePlace() })
      const n = screen.getByRole('spinbutton', { name: 'Chips in the stack' })
      expect(n).toHaveValue(1)
      expect(n).toHaveAttribute('max', '8')
      fireEvent.change(n, { target: { value: '3' } })
      expect(state.doc.stack.map((c) => c.flipped)).toEqual([false, true, false])
      expect(screen.getByRole('spinbutton', { name: 'Chips in the stack' })).toHaveValue(3)
    })

    it('a count below 1 or not a number is ignored', () => {
      renderPanel({ initialDoc: singleDoc({ foundry: 'none' }), initialPlace: holePlace() })
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Chips in the stack' }), { target: { value: '0' } })
      expect(spies.setDoc).not.toHaveBeenCalled()
    })

    it('taking chips off the top asks first, naming how many components go; No keeps them', () => {
      window.confirm.mockReturnValue(false)
      renderPanel({ initialDoc: flipDoc({ foundry: 'none' }) })
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Chips in the stack' }), { target: { value: '1' } })
      expect(window.confirm).toHaveBeenCalledWith('Take 1 chip off the top? 1 component goes with them.')
      expect(spies.setDoc).not.toHaveBeenCalled()
    })

    it('taking off chips with nothing on them does not ask', () => {
      renderPanel({ initialDoc: flipDoc({ foundry: 'none', instances: [] }) })
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Chips in the stack' }), { target: { value: '1' } })
      expect(window.confirm).not.toHaveBeenCalled()
      expect(state.doc.stack).toBeUndefined()
    })
  })
})

describe('the chips of a stack', () => {
  it('are listed top first with level, face, heights and the gap between them', () => {
    renderPanel({ initialDoc: flipDoc() })
    const list = screen.getByRole('list', { name: 'Chips, top of the stack first' })
    const items = within(list).getAllByRole('listitem')
    expect(items[0]).toHaveAttribute('data-chip', 'chip2')
    expect(items[0]).toHaveTextContent('Level 2 face down')
    expect(items[0]).toHaveTextContent('12 µm above Level 1; z 0.012 to 0.512 mm, patterned face at 0.012')
    expect(items[1]).toHaveAccessibleName('Between Level 2 and Level 1')
    expect(within(items[1]).getByRole('textbox', { name: 'Gap between chip2 and chip1' })).toHaveValue('12')
    expect(items[2]).toHaveTextContent('Level 1 face up')
    expect(items[2]).toHaveTextContent('The bottom of the stack; z -0.500 to 0.000 mm, patterned face at 0.000')
    expect(items[2]).toHaveClass('active')
  })

  it('clicking a chip\'s name designs that chip', () => {
    renderPanel({ initialDoc: flipDoc() })
    fireEvent.click(screen.getByRole('button', { name: /^Level 2\s*face down$/ }))
    expect(spies.onActive).toHaveBeenCalledWith('chip2')
    expect(screen.getByRole('button', { name: /^Level 2\s*face down$/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('the top chip cannot go up, the bottom one cannot go down; moving swaps them', () => {
    renderPanel({ initialDoc: flipDoc() })
    expect(screen.getByRole('button', { name: 'Move chip2 up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move chip1 down' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Move chip2 down' }))
    expect(state.doc.stack.map((c) => c.id)).toEqual(['chip2', 'chip1'])
    expect(state.doc.stack[0].gap).toBe(0) // the bottom chip has no gap
  })

  it('removing a chip with components asks, naming how many; with Yes they go and no chip is active', () => {
    renderPanel({ initialDoc: flipDoc() })
    fireEvent.click(screen.getByRole('button', { name: 'Remove chip2' }))
    expect(window.confirm).toHaveBeenCalledWith('Remove Level 2? Its 1 component goes with it.')
    expect(state.doc.stack).toBeUndefined() // one chip left: no stack
    expect(state.doc.instances.map((i) => i.id)).toEqual(['Q1'])
    expect(spies.onActive).toHaveBeenLastCalledWith(null)
  })

  it('removing a chip is canceled by No; an empty chip goes without asking', () => {
    window.confirm.mockReturnValue(false)
    renderPanel({ initialDoc: flipDoc() })
    fireEvent.click(screen.getByRole('button', { name: 'Remove chip2' }))
    expect(spies.setDoc).not.toHaveBeenCalled()
    renderPanel({ initialDoc: flipDoc({ instances: [] }) })
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove chip2' })[1])
    expect(window.confirm).toHaveBeenCalledTimes(1)
    expect(state.doc.stack).toBeUndefined()
  })

  it('edits a chip\'s name, material, size, thickness, offset and face, each merged under its own key', () => {
    renderPanel({ initialDoc: flipDoc() })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 name' }), { target: { value: 'readout' } })
    expect(spies.setDoc).toHaveBeenLastCalledWith(expect.anything(), 'chip-chip2-name')
    expect(screen.getByRole('button', { name: /Level 2 · readout/ })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'chip2 material' }), { target: { value: 'sapphire' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 width' }), { target: { value: '3.5' } })
    expect(spies.setDoc).toHaveBeenLastCalledWith(expect.anything(), 'chip-chip2-x')
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 height' }), { target: { value: '2' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 thickness' }), { target: { value: '0.3' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 offset x' }), { target: { value: '-1' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 offset y' }), { target: { value: '0.25' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'chip2 face down' }))
    expect(state.doc.stack[1]).toMatchObject({ name: 'readout', material: 'sapphire', size_x: 3.5, size_y: 2, thickness: 0.3, dx: -1, dy: 0.25, flipped: false })
  })

  it('a material not in the list (from a file) is still offered', () => {
    renderPanel({ initialDoc: flipDoc({ stack: [chip('chip1', { material: 'diamond' }), chip('chip2', { flipped: true, gap: 0.012 })] }) })
    expect(screen.getByRole('combobox', { name: 'chip1 material' })).toHaveValue('diamond')
  })

  it('number boxes keep a half-typed or too small value on screen but store only good numbers; leaving shows the stored one', () => {
    renderPanel({ initialDoc: flipDoc() })
    const w = screen.getByRole('textbox', { name: 'chip2 width' })
    fireEvent.change(w, { target: { value: '0' } }) // below the 0.01 mm minimum
    fireEvent.change(w, { target: { value: '' } })
    fireEvent.change(w, { target: { value: '1e' } })
    expect(w).toHaveValue('1e')
    expect(spies.setDoc).not.toHaveBeenCalled()
    fireEvent.blur(w)
    expect(w).toHaveValue('4')
  })

  it('the gap is typed in µm and stored in mm', () => {
    renderPanel({ initialDoc: flipDoc() })
    fireEvent.change(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' }), { target: { value: '12.5' } })
    expect(state.doc.stack[1].gap).toBeCloseTo(0.0125, 9)
    expect(spies.setDoc).toHaveBeenLastCalledWith(expect.anything(), 'chip-chip2-g')
  })

  it('Add a chip puts one on top (a single chip becomes a stack) and designs it; its thickness and gap are the user\'s', () => {
    renderPanel({ initialDoc: singleDoc(), initialPlace: holePlace() })
    fireEvent.click(screen.getByRole('button', { name: 'Add a chip' }))
    expect(state.doc.stack.map((c) => c.id)).toEqual(['chip1', 'chip2'])
    expect(state.doc.stack.map((c) => [c.thickness, c.gap])).toEqual([[null, 0], [null, null]])
    expect(spies.onActive).toHaveBeenCalledWith('chip2')
    // none filled in: the boxes are empty and marked, the heights wait for them, no other chip until they are set
    for (const name of ['chip1 thickness', 'chip2 thickness', 'Gap between chip2 and chip1']) {
      expect(screen.getByRole('textbox', { name })).toHaveValue('')
      expect(screen.getByRole('textbox', { name })).toHaveAttribute('aria-invalid', 'true')
    }
    expect(screen.getAllByText(/set its thickness for its height/)).toHaveLength(2)
    expect(screen.getByText(/Set its gap above Level 1/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add a chip' })).toBeDisabled()
    expect(screen.getByRole('note', { name: 'Chip sizes to set' })).toHaveTextContent('To set: Level 1 thickness; Level 2 thickness and gap.')
    fireEvent.change(screen.getByRole('textbox', { name: 'chip1 thickness' }), { target: { value: '0.5' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'chip2 thickness' }), { target: { value: '0.45' } })
    expect(screen.getByRole('note', { name: 'Chip sizes to set' })).toHaveTextContent('To set: Level 2 gap.')
    fireEvent.change(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' }), { target: { value: '12' } })
    expect(state.doc.stack.map((c) => [c.thickness, c.gap])).toEqual([[0.5, 0], [0.45, 0.012]])
    expect(screen.queryByRole('note', { name: 'Chip sizes to set' })).toBeNull()
    expect(screen.getByRole('textbox', { name: 'chip2 thickness' })).not.toHaveAttribute('aria-invalid')
    expect(screen.getByRole('button', { name: 'Add a chip' })).toBeEnabled()
  })
})

describe('ChipGap on its own (the 3D view\'s toolbar uses it too)', () => {
  it('labels the gap with the chip levels and stores µm as mm', () => {
    const setDoc = vi.fn()
    const doc = flipDoc()
    render(<ChipGap doc={doc} setDoc={setDoc} chip={doc.stack[1]} under={doc.stack[0]} />)
    expect(screen.getByText('Gap Level 2 ↕ Level 1')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' }), { target: { value: '-1' } })
    expect(setDoc).not.toHaveBeenCalled() // negative: not stored
    fireEvent.change(screen.getByRole('textbox', { name: 'Gap between chip2 and chip1' }), { target: { value: '5' } })
    expect(setDoc.mock.calls[0][0].stack[1].gap).toBeCloseTo(0.005, 9)
  })
})

describe('what to place and how', () => {
  it('on a stack, the kind is chosen from bumps, hardstops and holes; each keeps what was typed for it, a new one starts empty', () => {
    renderPanel({ initialDoc: flipDoc(), initialPlace: typedBump() })
    const kinds = screen.getByRole('radiogroup', { name: 'What to place' })
    expect(within(kinds).getByRole('radio', { name: 'Indium bump' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(kinds).getByRole('radio', { name: 'Hardstop' }))
    expect(state.place).toMatchObject({ kind: 'hardstop', on: 'chip1', size: null, shape: null, pitchX: null, pitchY: null, margin: null, clearance: null })
    expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toHaveValue('')
    expect(screen.getByText(/^Size \(µm\)/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Size of new ones' }), { target: { value: '80' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Shape of new ones' }), { target: { value: 'square' } })
    expect(screen.getByText(/Side \(µm\)/)).toBeInTheDocument()
    fireEvent.click(within(kinds).getByRole('radio', { name: 'Indium bump' }))
    expect(state.place).toMatchObject(typedBump()) // the bump's sizes as they were typed
    expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toHaveValue('25')
    fireEvent.click(within(kinds).getByRole('radio', { name: 'Hardstop' }))
    expect(state.place).toMatchObject({ kind: 'hardstop', size: 0.08, shape: 'square' })
  })

  it('a bump\'s "Stands on" lists every chip but the top one, with the chip above it', () => {
    const doc = flipDoc({ stack: [chip('chip1'), chip('chip2', { gap: 0.012 }), chip('chip3', { flipped: true, gap: 0.012 })] })
    renderPanel({ initialDoc: doc })
    const on = screen.getByRole('combobox', { name: 'Stands on' })
    expect(within(on).getAllByRole('option').map((o) => o.textContent)).toEqual(['Level 1 (under Level 2)', 'Level 2 (under Level 3)'])
    fireEvent.change(on, { target: { value: 'chip2' } })
    expect(state.place.on).toBe('chip2')
  })

  it('size, shape and the grid (center spacing x / y, distance from edge, gap to structures) are typed in µm and kept in mm', () => {
    renderPanel({ initialDoc: flipDoc() })
    // nothing filled in: every box empty and marked, the shape to choose
    for (const name of ['Size of new ones', 'Center spacing x', 'Center spacing y', 'Distance from edge', 'Gap to structures']) {
      expect(screen.getByRole('textbox', { name })).toHaveValue('')
      expect(screen.getByRole('textbox', { name })).toHaveAttribute('aria-invalid', 'true')
    }
    expect(screen.getByRole('combobox', { name: 'Shape of new ones' })).toHaveValue('')
    expect(screen.getByRole('combobox', { name: 'Shape of new ones' })).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(screen.getByRole('combobox', { name: 'Shape of new ones' }), { target: { value: 'round' } })
    expect(screen.getByText(/Diameter \(µm\)/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Size of new ones' }), { target: { value: '28' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Shape of new ones' }), { target: { value: 'square' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Center spacing x' }), { target: { value: '300' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Center spacing y' }), { target: { value: '250' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Distance from edge' }), { target: { value: '0' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Gap to structures' }), { target: { value: '10' } })
    expect(state.place).toMatchObject({ size: 0.028, shape: 'square', pitchX: 0.3, pitchY: 0.25, margin: 0, clearance: 0.01 })
    expect(screen.getByRole('textbox', { name: 'Size of new ones' })).not.toHaveAttribute('aria-invalid')
  })

  it('the bump rules shown are the foundry\'s; with no foundry there are none and bumps only may not overlap', () => {
    const { unmount } = renderPanel({ initialDoc: flipDoc() })
    expect(screen.getByText(/Bump rules \(the foundry's\): at least 25 µm between two bumps/)).toHaveTextContent(/250 µm square in each corner/)
    unmount()
    setBumpRules(bumpRulesOf('none'))
    renderPanel({ initialDoc: flipDoc() })
    expect(screen.getByText(/No bump rules/)).toBeInTheDocument()
    expect(screen.queryByText(/corner of every chip/)).toBeNull()
  })

  it('One at a time / Grid in an area toggle the placing mode and say what to do; Grid over the chip fills now', () => {
    renderPanel({ initialDoc: flipDoc(), initialPlace: typedBump() })
    expect(screen.queryByRole('note', { name: 'Sizes to set' })).toBeNull()
    const one = screen.getByRole('button', { name: 'One at a time' })
    fireEvent.click(one)
    expect(state.placing).toBe('single')
    expect(one).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Click on the chip to put one down. Escape stops.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Grid in an area' }))
    expect(state.placing).toBe('area')
    expect(screen.getByText('Drag a rectangle on the canvas: a grid of indium bumps fills it. Escape stops.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Grid in an area' }))
    expect(state.placing).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'One at a time' }))
    fireEvent.click(screen.getByRole('button', { name: 'One at a time' }))
    expect(state.placing).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Grid over the chip' }))
    expect(spies.onFillChip).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Grid over the chip' })).toHaveAttribute('title', 'A grid over where the two chips overlap')
  })

  it('flux holes go in the chip shown: on a stack its level, on a single chip "the chip"', () => {
    renderPanel({ initialDoc: flipDoc(), initialPlace: { ...holePlace(), size: 0.006, shape: 'square', pitchX: 0.05, pitchY: 0.05, margin: 0.04, clearance: 0.015 }, initialActive: 'chip2' })
    expect(screen.getByRole('textbox', { name: 'Holes in' })).toHaveValue('Level 2')
    expect(screen.getByRole('textbox', { name: 'Holes in' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Grid over the chip' })).toHaveAttribute('title', 'A grid over the whole ground plane of Level 2')
    expect(screen.queryByRole('spinbutton', { name: 'UBM square' })).toBeNull()
    expect(screen.getByText(/Built into the ground plane/)).toBeInTheDocument()
  })

  it('counts the bumps, hardstops and holes of a stack', () => {
    const doc = flipDoc({
      fixtures: [
        { id: 'B1', kind: 'bump', shape: 'round', x: 0, y: 0, size: 0.025, chip: 'chip1' },
        { id: 'B2', kind: 'bump', shape: 'round', x: 1, y: 0, size: 0.025, chip: 'chip1' },
        { id: 'H1', kind: 'hardstop', shape: 'square', x: 1, y: 1, size: 0.05, chip: 'chip1' },
      ],
      flux_holes: [{ id: 'F1', chip: 'chip2', x: 0, y: 0, size: 0.006, shape: 'square' }],
    })
    renderPanel({ initialDoc: doc })
    expect(screen.getByLabelText('Counts')).toHaveTextContent('2 bumps, 1 hardstops, 1 flux holes')
  })
})

describe('the selection', () => {
  const marked = () =>
    flipDoc({
      fixtures: [
        { id: 'B1', kind: 'bump', shape: 'round', x: 0.1, y: 0.2, size: 0.025, chip: 'chip1' },
        { id: 'B2', kind: 'bump', shape: 'round', x: 1, y: 0, size: 0.025, chip: 'chip1' },
        { id: 'H1', kind: 'hardstop', shape: 'square', x: 1, y: 1, size: 0.05, chip: 'chip1' },
      ],
      flux_holes: [
        { id: 'F1', chip: 'chip2', x: 0, y: 0, size: 0.006, shape: 'square' },
        { id: 'F2', chip: 'chip1', x: 0, y: 0, size: 0.006, shape: 'square' },
      ],
    })

  it('Select all picks the bumps on the chosen chip only (not the hardstops)', () => {
    renderPanel({ initialDoc: marked() })
    fireEvent.click(screen.getByRole('button', { name: 'Select all indium bumps on that chip' }))
    expect([...state.selection]).toEqual(['B1', 'B2'])
    expect(within(screen.getByRole('group', { name: 'Selected' })).getByText('2')).toBeInTheDocument()
  })

  it('Select all holes picks the holes of the chip shown', () => {
    renderPanel({ initialDoc: marked(), initialPlace: holePlace(), initialActive: 'chip2' })
    fireEvent.click(screen.getByRole('button', { name: 'Select all flux holes in Level 2' }))
    expect([...state.selection]).toEqual(['F1'])
  })

  it('on a single chip, Select all holes picks the holes that belong to no chip', () => {
    const doc = singleDoc({ flux_holes: [{ id: 'F1', chip: null, x: 0, y: 0, size: 0.006, shape: 'square' }, { id: 'F2', x: 1, y: 0, size: 0.006, shape: 'square' }] })
    renderPanel({ initialDoc: doc, initialPlace: holePlace() })
    fireEvent.click(screen.getByRole('button', { name: 'Select all flux holes in the chip' }))
    expect([...state.selection]).toEqual(['F1', 'F2'])
  })

  it('Clear only clears the selection', () => {
    renderPanel({ initialDoc: marked(), initialSelection: new Set(['B1', 'F1']) })
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(state.selection.size).toBe(0)
    expect(spies.setDoc).not.toHaveBeenCalled()
    act(() => {}) // re-render without a selection
    expect(screen.queryByRole('group', { name: 'Selected' })).toBeNull()
  })

  it('Delete removes exactly the selected bumps and holes', () => {
    renderPanel({ initialDoc: marked(), initialSelection: new Set(['B1', 'F1']) })
    fireEvent.click(within(screen.getByRole('group', { name: 'Selected' })).getByRole('button', { name: 'Delete' }))
    expect(state.doc.fixtures.map((f) => f.id)).toEqual(['B2', 'H1'])
    expect(state.doc.flux_holes.map((h) => h.id)).toEqual(['F2'])
    expect(state.selection.size).toBe(0)
  })

  it('one selected bump gets a property box: position, size, shape and the chip it stands on', () => {
    renderPanel({ initialDoc: marked(), initialSelection: new Set(['B1']) })
    const box = screen.getByRole('group', { name: 'Properties of B1' })
    expect(box).toHaveTextContent('B1 indium bump')
    expect(within(box).getByRole('textbox', { name: 'B1 x' })).toHaveValue('0.1')
    expect(within(box).getByRole('textbox', { name: 'B1 size' })).toHaveValue('25')
    expect(within(box).getByRole('textbox', { name: 'B1 size' })).toBeEnabled() // its own size: no IndiumBump drawn
    fireEvent.change(within(box).getByRole('textbox', { name: 'B1 x' }), { target: { value: '0.4' } })
    expect(spies.setDoc).toHaveBeenLastCalledWith(expect.anything(), 'fx-B1-x')
    fireEvent.change(within(box).getByRole('textbox', { name: 'B1 y' }), { target: { value: '-0.3' } })
    fireEvent.change(within(box).getByRole('textbox', { name: 'B1 size' }), { target: { value: '36' } })
    fireEvent.change(within(box).getByRole('combobox', { name: 'B1 shape' }), { target: { value: 'square' } })
    expect(state.doc.fixtures[0]).toMatchObject({ x: 0.4, y: -0.3, size: 0.036, shape: 'square', chip: 'chip1' })
    expect(within(box).getByText(/Side \(µm\)/)).toBeInTheDocument()
    expect(within(within(box).getByRole('combobox', { name: 'B1 stands on' })).getAllByRole('option').map((o) => o.value)).toEqual(['chip1'])
  })

  it('a bump can be put on another chip of a three-chip stack', () => {
    const doc = { ...marked(), stack: [chip('chip1'), chip('chip2', { gap: 0.012 }), chip('chip3', { flipped: true, gap: 0.012 })] }
    renderPanel({ initialDoc: doc, initialSelection: new Set(['B1']) })
    fireEvent.change(screen.getByRole('combobox', { name: 'B1 stands on' }), { target: { value: 'chip2' } })
    expect(state.doc.fixtures[0].chip).toBe('chip2')
  })

  it('one selected hole: its own chip\'s frame, no "stands on"', () => {
    renderPanel({ initialDoc: marked(), initialSelection: new Set(['F1']) })
    const box = screen.getByRole('group', { name: 'Properties of F1' })
    expect(box).toHaveTextContent("F1 flux hole in Level 2 (its own chip's frame)")
    expect(within(box).queryByRole('combobox', { name: 'F1 stands on' })).toBeNull()
    fireEvent.change(within(box).getByRole('textbox', { name: 'F1 y' }), { target: { value: '0.5' } })
    expect(state.doc.flux_holes[0].y).toBe(0.5)
  })

  it('each merged underbump group has its margins (µm), refused where its rectangle would reach into a corner zone', () => {
    const bumps = [{ id: 'B1', kind: 'bump', shape: 'round', x: -1, y: -0.8, size: 0.015, chip: 'chip1' }, { id: 'B2', kind: 'bump', shape: 'round', x: -1, y: -0.7, size: 0.015, chip: 'chip1' }]
    renderPanel({ initialDoc: flipDoc({ fixtures: bumps, bump_groups: [{ id: 'G1', members: ['B1', 'B2'] }] }) })
    const box = screen.getByRole('table', { name: 'Merged underbumps' }) // one compact row per group, in a box that folds
    expect(box).toHaveTextContent('G1 · 2')
    expect(within(box).getByRole('textbox', { name: 'G1 margin x' })).toHaveValue('0')
    fireEvent.change(within(box).getByRole('textbox', { name: 'G1 margin y' }), { target: { value: '190' } })
    expect(state.doc.bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2'], margin_y: 0.19 }])
    expect(spies.setDoc).toHaveBeenLastCalledWith(state.doc, 'bump-group-G1-margin_y')
    // Level 2's corner zone is x -1.5 .. -1.25, y -1.2 .. -0.95: 300 µm each side in x takes the rectangle into it
    fireEvent.change(within(box).getByRole('textbox', { name: 'G1 margin x' }), { target: { value: '300' } })
    expect(state.doc.bump_groups[0].margin_x).toBeUndefined()
    expect(screen.getByRole('alert')).toHaveTextContent(/Not changed: No bumps in the 250 µm corner zones/)
    fireEvent.change(within(box).getByRole('textbox', { name: 'G1 margin x' }), { target: { value: '5' } })
    expect(state.doc.bump_groups[0]).toMatchObject({ margin_x: 0.005, margin_y: 0.19 })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('no merged groups, no margins', () => {
    renderPanel({ initialDoc: flipDoc() })
    expect(screen.queryByRole('group', { name: 'Merged underbumps' })).toBeNull()
  })

  it('a selected id that no longer exists shows no property box', () => {
    renderPanel({ initialDoc: marked(), initialSelection: new Set(['B99']) })
    expect(screen.queryByRole('group', { name: /Properties of/ })).toBeNull()
  })
})

describe('Use predetermined grid', () => {
  const box = () => screen.queryByRole('checkbox', { name: /Use predetermined grid/ })

  it('is offered for bumps when the design has its own grid, and then the spacing is the grid pitch', () => {
    renderPanel({ initialDoc: flipDoc({ bump_grid: { pitch: 0.12, x: 0.03, y: 0.03 } }) })
    expect(box()).not.toBeChecked()
    expect(box().closest('label')).toHaveTextContent('(120 µm)')
    expect(screen.getByRole('textbox', { name: 'Center spacing x' })).toBeEnabled()
    fireEvent.click(box())
    expect(state.place.useGrid).toBe(true)
    for (const name of ['Center spacing x', 'Center spacing y']) {
      expect(screen.getByRole('textbox', { name })).toBeDisabled()
      expect(screen.getByRole('textbox', { name })).toHaveValue('120')
    }
    expect(screen.getByRole('textbox', { name: 'Distance from edge' })).toBeEnabled() // still applies
  })

  it('a design without a grid gets none when it is ticked: its spacing and point are typed, and it is kept once all three are', () => {
    renderPanel({ initialDoc: flipDoc(), initialPlace: typedBump() })
    expect(box()).not.toBeChecked()
    fireEvent.click(box())
    expect(state.doc.bump_grid).toBeUndefined() // nothing filled in
    expect(state.place.useGrid).toBe(true)
    for (const name of ['Grid spacing', 'Grid through x', 'Grid through y']) {
      expect(screen.getByRole('textbox', { name })).toHaveValue('')
      expect(screen.getByRole('textbox', { name })).toHaveAttribute('aria-invalid', 'true')
    }
    expect(screen.getByRole('button', { name: 'Grid over the chip' })).toBeDisabled() // the grid is what is missing
    expect(screen.getByRole('note', { name: 'Sizes to set' })).toHaveTextContent('One at a time is ready; for a grid also the predetermined grid.')
    fireEvent.change(screen.getByRole('textbox', { name: 'Grid spacing' }), { target: { value: '150' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Grid through x' }), { target: { value: '-10' } })
    expect(state.doc.bump_grid).toBeUndefined() // not yet: the point is half typed
    expect(screen.getByRole('textbox', { name: 'Grid spacing' })).toHaveValue('150')
    fireEvent.change(screen.getByRole('textbox', { name: 'Grid through y' }), { target: { value: '0' } })
    expect(state.doc.bump_grid).toEqual({ pitch: 0.15, x: -0.01, y: 0 })
    expect(screen.getByRole('textbox', { name: 'Center spacing x' })).toHaveValue('150')
    expect(screen.getByRole('button', { name: 'Grid over the chip' })).toBeEnabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'Grid spacing' }), { target: { value: '120' } })
    expect(state.doc.bump_grid).toEqual({ pitch: 0.12, x: -0.01, y: 0 })
    fireEvent.click(box()) // off: the grid stays with the design, the fields go
    expect(state.place.useGrid).toBe(false)
    expect(state.doc.bump_grid.pitch).toBe(0.12)
    expect(screen.queryByRole('textbox', { name: 'Grid spacing' })).toBeNull()
  })

  it('is not there for flux holes', () => {
    renderPanel({ initialDoc: flipDoc({ bump_grid: { pitch: 0.12, x: 0, y: 0 } }), initialPlace: holePlace() })
    expect(box()).toBeNull()
  })
})

describe('every size is the user\'s: nothing is placed before it is set', () => {
  it('without the sizes the placing buttons wait, and the note says what to set for one and for a grid', () => {
    renderPanel({ initialDoc: flipDoc({ bump_pads: undefined }) })
    for (const name of ['One at a time', 'Grid in an area', 'Grid over the chip']) expect(screen.getByRole('button', { name })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'One at a time' })).toHaveAttribute('title', 'Set the size, shape, UBM square first')
    const note = screen.getByRole('note', { name: 'Sizes to set' })
    expect(note).toHaveTextContent('To place one, set the size, shape, UBM square; for a grid also the center spacing, distance from edge, gap to structures. Nothing is filled in for you.')
    fireEvent.change(screen.getByRole('combobox', { name: 'Shape of new ones' }), { target: { value: 'round' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Size of new ones' }), { target: { value: '25' } })
    expect(note).toHaveTextContent('To place one, set the UBM square;')
    // the UBM square under every bump: the design's, typed in µm
    const ubm = screen.getByRole('textbox', { name: 'UBM square' })
    expect(ubm).toHaveValue('')
    expect(ubm).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(ubm, { target: { value: '34' } })
    expect(state.doc.bump_pads).toEqual({ middle: 0.034 })
    expect(screen.getByRole('button', { name: 'One at a time' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Grid in an area' })).toBeDisabled()
    expect(note).toHaveTextContent('One at a time is ready; for a grid also the center spacing, distance from edge, gap to structures.')
    for (const [name, value] of [['Center spacing x', '300'], ['Center spacing y', '300'], ['Distance from edge', '100'], ['Gap to structures', '20']]) {
      fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
    }
    expect(screen.queryByRole('note', { name: 'Sizes to set' })).toBeNull()
    for (const name of ['One at a time', 'Grid in an area', 'Grid over the chip']) expect(screen.getByRole('button', { name })).toBeEnabled()
  })

  it('a hardstop needs its clearance - the design\'s, typed in µm (0: no opening)', () => {
    renderPanel({ initialDoc: flipDoc({ hardstop_clearance: undefined }), initialPlace: { kind: 'hardstop', on: 'chip1', size: 0.08, shape: 'square' } })
    const cl = screen.getByRole('textbox', { name: 'Hardstop clearance' })
    expect(cl).toHaveValue('')
    expect(cl).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: 'One at a time' })).toBeDisabled()
    expect(screen.getByRole('note', { name: 'Sizes to set' })).toHaveTextContent('To place one, set the clearance')
    fireEvent.change(cl, { target: { value: '120' } })
    expect(state.doc.hardstop_clearance).toBeCloseTo(0.12, 9)
    expect(spies.setDoc).toHaveBeenLastCalledWith(expect.anything(), 'hardstop-clearance')
    expect(screen.getByRole('button', { name: 'One at a time' })).toBeEnabled()
    fireEvent.change(cl, { target: { value: '0' } })
    expect(state.doc.hardstop_clearance).toBe(0)
    expect(screen.getByRole('button', { name: 'One at a time' })).toBeEnabled()
  })

  it('a placing mode on when a size goes stays switchable off', () => {
    renderPanel({ initialDoc: flipDoc(), initialPlace: { ...typedBump(), size: null }, initialPlacing: 'single' })
    const one = screen.getByRole('button', { name: 'One at a time' })
    expect(one).toBeEnabled() // pressed: it can be turned off
    fireEvent.click(one)
    expect(state.placing).toBeNull()
    expect(one).toBeDisabled()
  })
})

describe('the IndiumBump / HardStop shapes (the Component Builder)', () => {
  it('none drawn: Define is offered, Edit waits for it; Define asks the page to open the builder on a new one', () => {
    const onDefinePart = vi.fn()
    const onEditPart = vi.fn()
    renderPanel({ initialDoc: flipDoc(), onDefinePart, onEditPart })
    const group = screen.getByRole('group', { name: 'IndiumBump shape' })
    expect(group).toHaveTextContent('No IndiumBump shape yet: new indium bumps take the size and shape above.')
    const define = within(group).getByRole('button', { name: 'Define IndiumBump shape' })
    const edit = within(group).getByRole('button', { name: 'Edit IndiumBump shape' })
    expect(define).toBeEnabled()
    expect(edit).toBeDisabled()
    expect(edit).toHaveAttribute('title', 'Define the IndiumBump shape first')
    fireEvent.click(define)
    expect(onDefinePart).toHaveBeenCalledWith('bump')
    // the hardstop has its own
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'What to place' })).getByRole('radio', { name: 'Hardstop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Define HardStop shape' }))
    expect(onDefinePart).toHaveBeenLastCalledWith('hardstop')
    expect(screen.getByRole('button', { name: 'Edit HardStop shape' })).toBeDisabled()
    expect(onEditPart).not.toHaveBeenCalled()
    // flux holes have none
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'What to place' })).getByRole('radio', { name: 'Flux hole' }))
    expect(screen.queryByRole('button', { name: /Define .* shape/ })).toBeNull()
  })

  it('a file there but not readable: Edit opens it, Define is not offered again; the sizes stay the user\'s', () => {
    applyStackParts({ bump: { exists: true, defined: false }, hardstop: {} })
    const onEditPart = vi.fn()
    renderPanel({ initialDoc: flipDoc(), onDefinePart: vi.fn(), onEditPart })
    expect(screen.getByRole('button', { name: 'Define IndiumBump shape' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Define IndiumBump shape' })).toHaveAttribute('title', 'IndiumBump is defined: edit it')
    fireEvent.click(screen.getByRole('button', { name: 'Edit IndiumBump shape' }))
    expect(onEditPart).toHaveBeenCalledWith('bump')
    expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toBeEnabled()
  })

  it('drawn: every bump takes its size, shape and UBM - the panel shows them, locked', () => {
    expect(PART_STATE.bump.exists).toBe(false)
    applyStackParts({ bump: { size: 0.024, shape: 'square', ubm: 0.044, exists: true, defined: true }, hardstop: {} })
    renderPanel({ initialDoc: flipDoc({ bump_pads: undefined, fixtures: [{ id: 'B1', kind: 'bump', shape: 'square', x: 0, y: 0, size: 0.024, chip: 'chip1' }] }), initialSelection: new Set(['B1']) })
    expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toHaveValue('24')
    expect(screen.getByRole('textbox', { name: 'Size of new ones' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Shape of new ones' })).toHaveValue('square')
    expect(screen.getByRole('combobox', { name: 'Shape of new ones' })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'UBM square' })).toHaveValue('44')
    expect(screen.getByRole('textbox', { name: 'UBM square' })).toBeDisabled()
    expect(screen.getByRole('group', { name: 'IndiumBump shape' })).toHaveTextContent('Shape, size, UBM: the IndiumBump component you drew.')
    expect(screen.getByRole('textbox', { name: 'B1 size' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'One at a time' })).toBeEnabled() // nothing left to type for one at a time
  })
})
