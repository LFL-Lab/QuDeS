import { useMemo, useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateDetailed, withDefaults } from '../sketch/model.js'
import * as ops from '../sketch/ops.js'
import { CodePanel, ConstraintsPanel, PinsPanel } from './BuilderPanels.jsx'

// The Constraints, Pins and Code tabs of the Component builder (builder/BuilderPanels.jsx), rendered on their own around a
// definition held in state; edits go through `draft` (preview) / `commit` (one undo step), refusals to `notify`.
//
// Constraints tab: with two corners selected (the second follows the first) Horizontal, Vertical, Coincident, Distance x / y,
// Length and Symmetric about x = / y = <the value typed>; with one, Fix. Each constraint is listed with its points; a
// distance shows its axis and which end stays when it changes; a value (distance, length) is editable, a length's angle too;
// a plain-number value can be named (made a parameter, asked for with a prompt); x removes it (the corners keep where they
// are). Refusals (a coordinate already driven, a point fixed twice) are notified.
//
// Pins tab: each pin with its name (renamed; a bad or taken name refused), x, y, angle (degrees, 0 = +x) and width, all
// formulas; a pin of an attachment says what the component calls it on each side; a pin whose formulas fail says so; Add
// pin adds one at the origin and selects it; the pin's name selects it; Delete removes it.
//
// Code tab (CodePanel): the Python that Save writes (POST /sketch/codegen, 300 ms after the last change) and the sketch's
// JSON, shown read-only. JSON: Edit, then Apply replaces the drawing (invalid JSON or something that is not a definition is
// refused with the reason); Cancel drops the edit. Python: editable only once the component is saved with no changes since
// (the file on disk is read with GET /sketch/<name>/code); saving an edit asks first, writes it (PUT .../code) and the file
// counts as edited by hand - shown as it is on disk, with a link back to the generated code. The label and help name the
// tool the code is for (Qiskit Metal class, gdsfactory cell, gdswell cell).

const api = vi.hoisted(() => ({ sketch: { codegen: vi.fn(), code: vi.fn(), writeCode: vi.fn() } }))
vi.mock('../api/client.js', () => ({ api }))

const base = () => withDefaults({ name: 'Demo' })
const rect = (d = base(), box = [-40, -20, 40, 20]) => ops.addRect(d, ...box).defn
const evOf = (d) => {
  const { result, corners } = evaluateDetailed(d)
  return { ...result, corner: corners }
}
const pick = (shapes = [], points = [], edge = null, pin = null) => ({ shapes: new Set(shapes), points: new Set(points), edge, pin })

let commits
let drafts
let notify
let current

function Harness({ initial, selection: sel = pick(), Panel }) {
  const [defn, setDefn] = useState(initial)
  const [selection, setSelection] = useState(sel)
  const ev = useMemo(() => evOf(defn), [defn])
  current = { defn, selection }
  return (
    <Panel
      defn={defn}
      ev={ev}
      selection={selection}
      setSelection={setSelection}
      draft={(d) => drafts.push(d)}
      commit={(d) => {
        commits.push(d)
        setDefn(d)
      }}
      notify={notify}
    />
  )
}

const commitText = (label, text) => {
  const f = screen.getByLabelText(label)
  fireEvent.focus(f)
  fireEvent.change(f, { target: { value: text } })
  fireEvent.blur(f)
}
const button = (name) => screen.getByRole('button', { name })

beforeEach(() => {
  commits = []
  drafts = []
  notify = vi.fn()
})
afterEach(() => vi.restoreAllMocks())

describe('Constraints tab', () => {
  // two free rectangles: no constraints, so any relation can be added between their corners
  const free = () => ({ ...rect(rect(), [60, -10, 80, 10]), constraints: [] })
  const panel = (initial, selection) => render(<Harness initial={initial} selection={selection} Panel={ConstraintsPanel} />)

  it('the buttons need two corners (Fix one); with none it says there are no constraints', () => {
    panel(free(), pick())
    for (const name of ['Horizontal', 'Vertical', 'Coincident', 'Distance x', 'Distance y', 'Length', 'Fix', 'Symmetric (x = …)', 'Symmetric (y = …)']) expect(button(name)).toBeDisabled()
    expect(screen.getByText('No constraints. Rectangles come with horizontal and vertical ones.')).toBeInTheDocument()
  })

  it('two corners: each relation is added with the second following the first', () => {
    const expected = {
      Horizontal: { type: 'horizontal', a: 'p2', b: 'p5' },
      Vertical: { type: 'vertical', a: 'p2', b: 'p5' },
      Coincident: { type: 'coincident', a: 'p2', b: 'p5' },
      'Distance x': { type: 'distance', a: 'p2', b: 'p5', axis: 'x', value: '20' },
      'Distance y': { type: 'distance', a: 'p2', b: 'p5', axis: 'y', value: '10' },
      Length: { type: 'length', a: 'p2', b: 'p5', value: '22.3607', angle: '26.5651' },
    }
    for (const [name, c] of Object.entries(expected)) {
      const { unmount } = panel(free(), pick(['s1'], ['p2', 'p5']))
      fireEvent.click(button(name))
      expect(current.defn.constraints).toEqual([{ id: 'k1', ...c }])
      unmount()
    }
  })

  it('symmetric about the line typed: across x = value or y = value', () => {
    const { unmount } = panel(free(), pick(['s1'], ['p2', 'p5']))
    commitText('Mirror line', '50')
    fireEvent.click(button('Symmetric (x = …)'))
    expect(current.defn.constraints[0]).toEqual({ id: 'k1', type: 'symmetric', a: 'p2', b: 'p5', axis: 'y', about: '50' })
    expect(screen.getByText(/about x = 50/)).toBeInTheDocument()
    unmount()
    panel(free(), pick(['s1'], ['p2', 'p5']))
    fireEvent.click(button('Symmetric (y = …)'))
    expect(current.defn.constraints[0]).toMatchObject({ axis: 'x', about: '0' })
    expect(screen.getByText(/about y = 0/)).toBeInTheDocument()
  })

  it('one corner can be fixed, but not twice', () => {
    panel(free(), pick(['s1'], ['p1']))
    fireEvent.click(button('Fix'))
    expect(current.defn.constraints).toEqual([{ id: 'k1', type: 'fixed', a: 'p1' }])
    fireEvent.click(button('Fix'))
    expect(notify).toHaveBeenLastCalledWith('p1 is already fixed')
    expect(within(screen.getByRole('listitem')).getByText('fixed')).toBeInTheDocument()
  })

  it('lists the constraints by kind: the sizes open first, the level and upright ones closed, as chips under each shape', () => {
    let d = rect()
    d = ops.addRect(d, 60, -10, 80, 10).defn // a second rectangle: four more level / upright ones
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    panel(d, pick())
    const groups = [...document.querySelectorAll('.bp-cgroup')]
    expect(groups.map((g) => [g.dataset.group, g.open])).toEqual([['size', true], ['horizontal', false], ['vertical', false]])
    expect(groups[0].querySelector('summary')).toHaveTextContent('Sizes (1)')
    expect(groups[1].querySelector('summary')).toHaveTextContent('Horizontal (4)')
    const rows = [...groups[1].querySelectorAll('.bp-chip-rows > li')].map((li) => li.querySelector('.bp-chip-shape').textContent)
    expect(rows).toEqual(['shape1', 'shape2']) // each shape's on a row of its own
    fireEvent.click(within(groups[1]).getAllByRole('button', { name: /^Remove k/ })[0]) // a chip's x removes it
    expect(document.querySelector('[data-group="horizontal"] summary')).toHaveTextContent('Horizontal (3)')
  })

  it('the sizes are listed newest first, right under the buttons that add them', () => {
    let d = rect()
    d = ops.addRect(d, 60, -10, 80, 10).defn
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'y' }).defn
    panel(d, pick())
    const rows = [...document.querySelectorAll('[data-group="size"] [data-constraint]')].map((r) => r.dataset.constraint)
    expect(rows).toEqual(['k10', 'k9'])
  })

  it('the same constraint twice on two corners is refused', () => {
    panel(rect(), pick(['s1'], ['p1', 'p2'])) // p1 and p2 are the level bottom side already
    fireEvent.click(button('Horizontal'))
    expect(notify).toHaveBeenLastCalledWith('p1 and p2 already have a horizontal constraint (k1)')
  })

  it('a distance shows its axis and which end stays; its value is edited; a plain number can be named', () => {
    let d = free()
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue(null)
    panel(d, pick())
    const sizeRow = document.querySelector('[data-constraint="k1"]') // its row in the Sizes table: corners, axis, value, what stays
    const item = within(sizeRow)
    expect([...sizeRow.cells].slice(0, 2).map((td) => td.textContent)).toEqual(['p2 → p5', 'x'])
    expect(item.getByLabelText('What stays when k1 changes')).toHaveValue('p2')
    fireEvent.focus(screen.getByLabelText('Value of k1'))
    fireEvent.change(screen.getByLabelText('Value of k1'), { target: { value: '30' } })
    expect(drafts.at(-1).constraints[0].value).toBe('30')
    fireEvent.blur(screen.getByLabelText('Value of k1'))
    expect(current.defn.constraints[0].value).toBe('30')
    fireEvent.click(button('Name it'))
    expect(prompt).toHaveBeenCalledWith('Name for the parameter', 'dim_k1')
    expect(commits).toHaveLength(1) // canceled
    prompt.mockReturnValue('1x')
    fireEvent.click(button('Name it'))
    expect(notify).toHaveBeenLastCalledWith('A parameter name uses letters, digits and underscores and starts with a letter')
    prompt.mockReturnValue(' gap ')
    fireEvent.click(button('Name it'))
    expect(current.defn.params).toEqual([expect.objectContaining({ name: 'gap', value: 30, exposed: true })])
    expect(current.defn.constraints[0].value).toBe('gap')
    expect(screen.queryByRole('button', { name: 'Name it' })).toBeNull() // a formula is not a plain number
  })

  it('which end of a distance stays: the middle, or the other end', () => {
    let d = free()
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    panel(d, pick())
    fireEvent.change(screen.getByLabelText('What stays when k1 changes'), { target: { value: 'mid' } })
    expect(current.defn.constraints[0]).toMatchObject({ a: 'p2', b: 'p5', mid: '50' })
    fireEvent.change(screen.getByLabelText('What stays when k1 changes'), { target: { value: 'p5' } })
    expect(current.defn.constraints[0]).toMatchObject({ a: 'p5', b: 'p2', value: '-20' })
  })

  it('an end that a formula places cannot be the one that moves', () => {
    let d = free()
    d = ops.addParam(d, 'w', 60).defn
    d = ops.setPointField(d, 'p2', 'x', 'w - 20')
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    panel(d, pick())
    fireEvent.change(screen.getByLabelText('What stays when k1 changes'), { target: { value: 'p5' } })
    expect(notify).toHaveBeenLastCalledWith('The other end cannot be kept: p2 x is placed by its formula w - 20')
  })

  it('a length shows its value and angle, each editable', () => {
    let d = free()
    d = ops.addConstraint(d, evOf(d), { type: 'length', a: 'p2', b: 'p5' }).defn
    panel(d, pick())
    fireEvent.focus(screen.getByLabelText('Angle of k1'))
    fireEvent.change(screen.getByLabelText('Angle of k1'), { target: { value: '45' } })
    expect(drafts.at(-1).constraints[0].angle).toBe('45')
    fireEvent.blur(screen.getByLabelText('Angle of k1'))
    expect(current.defn.constraints[0].angle).toBe('45')
    expect(screen.queryByLabelText('What stays when k1 changes')).toBeNull()
  })

  it('x removes a constraint and the corner it drove stays where it is', () => {
    let d = free()
    d = ops.addConstraint(d, evOf(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x', value: '30' }).defn
    panel(d, pick())
    fireEvent.click(button('Remove k1'))
    expect(current.defn.constraints).toEqual([])
    expect(current.defn.shapes[1].points[0].x).toBe('70') // where the dimension had put it
  })
})

describe('Pins tab', () => {
  const panel = (initial, selection = pick()) => render(<Harness initial={initial} selection={selection} Panel={PinsPanel} />)

  it('Add pin adds one at the origin and selects it; its name selects it; Delete removes it', () => {
    panel(rect())
    fireEvent.click(button('Add pin'))
    expect(current.defn.pins).toEqual([{ name: 'pin1', x: '0', y: '0', angle: '0', width: '10' }])
    expect(current.selection.pin).toBe('pin1')
    expect(screen.getByRole('listitem')).toHaveClass('selected')
    fireEvent.click(button('Add pin'))
    expect(current.selection.pin).toBe('pin2')
    fireEvent.click(button('pin1'))
    expect(current.selection.pin).toBe('pin1')
    fireEvent.click(button('Delete pin pin1'))
    expect(current.defn.pins.map((p) => p.name)).toEqual(['pin2'])
  })

  it('a pin is renamed (a bad or taken name refused) and its position, angle and width are formulas', () => {
    let d = ops.addPin(rect(), { name: 'a' }).defn
    d = ops.addPin(d, { name: 'b' }).defn
    panel(d)
    commitText('Name of pin a', 'b')
    expect(notify).toHaveBeenLastCalledWith('There is already a pin named b')
    commitText('Name of pin a', '9a')
    expect(notify).toHaveBeenLastCalledWith('A pin name uses letters, digits and underscores and starts with a letter')
    commitText('Name of pin a', ' a ') // the same name: nothing
    expect(commits).toHaveLength(0)
    commitText('Name of pin a', 'input')
    expect(current.defn.pins.map((p) => p.name)).toEqual(['input', 'b'])
    fireEvent.focus(screen.getByLabelText('Pin input x'))
    fireEvent.change(screen.getByLabelText('Pin input x'), { target: { value: 'p2x' } })
    expect(drafts.at(-1).pins[0].x).toBe('p2x')
    fireEvent.blur(screen.getByLabelText('Pin input x'))
    commitText('Pin input angle', '180')
    commitText('Pin input width', '15')
    commitText('Pin input y', '-5')
    expect(current.defn.pins[0]).toEqual({ name: 'input', x: 'p2x', y: '-5', angle: '180', width: '15' })
    expect(screen.getAllByText('Angle (°)')).toHaveLength(2) // one per pin
  })

  it('a pin whose formulas fail says so', () => {
    panel(ops.addPin(rect(), { name: 'a', x: 'nowhere' }).defn)
    expect(screen.getByText('This pin has a problem in its formulas.')).toBeInTheDocument()
  })

  it('a pin of an attachment says what the component calls it on each side', () => {
    let d = rect(rect(), [60, -10, 80, 10])
    d = ops.addPin(d, { name: 'tip', x: 80 }).defn
    d = ops.addPin(d, { name: 'base', x: -40 }).defn
    d = ops.addAttach(d, ['s2'], evOf(d), 'claw').defn
    d = ops.addQuarterTurns(d, 's3')
    panel(d)
    expect(screen.getByLabelText('Pin tip in the component')).toHaveTextContent('In the component: east, north, west, south - one on each side of claw, named after it.')
    expect(screen.queryByLabelText('Pin base in the component')).toBeNull()
  })
})

describe('Code tab', () => {
  beforeEach(() => {
    api.sketch.codegen.mockResolvedValue({ source: 'class Demo(QComponent):\n    pass\n' })
    api.sketch.code.mockResolvedValue({ source: 'GENERATED ON DISK', path: 'D:/c/demo.py', exists: true, edited: false })
    api.sketch.writeCode.mockResolvedValue({ source: 'mine', path: 'D:/c/demo.py', exists: true, edited: true })
  })

  const show = (props = {}) => {
    const commit = vi.fn()
    const notifyCode = vi.fn()
    const utils = render(<CodePanel defn={rect()} commit={commit} notify={notifyCode} {...props} />)
    return { ...utils, commit, notifyCode }
  }

  it('shows the generated class a moment after the drawing changes', async () => {
    show()
    expect(await screen.findByText('Demo', { selector: '.tok-class' })).toBeInTheDocument()
    expect(api.sketch.codegen).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Qiskit Metal class')).toHaveTextContent('class Demo(QComponent)')
    expect(screen.getByText(/The Qiskit Metal class that Save writes/)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Python' })).toHaveAttribute('aria-selected', 'true')
  })

  it('a code generation failure is shown without its status number', async () => {
    api.sketch.codegen.mockRejectedValueOnce(new Error('422 shape1 has a problem'))
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('shape1 has a problem')
    expect(screen.getByRole('alert').textContent).not.toMatch(/422/)
  })

  it('gdsfactory and gdswell code is labeled and explained as their cell', async () => {
    const { rerender } = show({ defn: { ...rect(), target: 'gdsfactory' } })
    expect(screen.getByLabelText('gdsfactory cell')).toBeInTheDocument()
    expect(screen.getByText(/The gdsfactory cell that Save writes/)).toBeInTheDocument()
    rerender(<CodePanel defn={{ ...rect(), target: 'gdswell' }} />)
    expect(screen.getByLabelText('gdswell cell')).toBeInTheDocument()
    expect(screen.getByText(/the pins become CPW ports/)).toBeInTheDocument()
    await waitFor(() => expect(api.sketch.codegen).toHaveBeenCalled())
  })

  it('Python cannot be edited before the component is saved', () => {
    show()
    expect(button('Edit')).toBeDisabled()
    expect(button('Edit')).toHaveAttribute('title', 'Save the component first: the code you edit is the saved file')
    expect(api.sketch.code).not.toHaveBeenCalled()
  })

  it('JSON: shown as <name>.sketch.json; Edit, then invalid JSON or a non-definition is refused with the reason', async () => {
    const { commit } = show()
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }))
    expect(screen.getByLabelText('Demo.sketch.json')).toHaveTextContent('"name": "Demo"')
    expect(button('Edit')).toHaveAttribute('title', 'Edit the definition directly; Apply puts it in the drawing')
    fireEvent.click(button('Edit'))
    const area = screen.getByRole('textbox', { name: 'Edit Demo.sketch.json' })
    fireEvent.change(area, { target: { value: '{ nope' } })
    fireEvent.click(button('Apply'))
    expect(screen.getByRole('alert')).toHaveTextContent(/^Not valid JSON: /)
    fireEvent.change(area, { target: { value: '[1, 2]' } })
    fireEvent.click(button('Apply'))
    expect(screen.getByRole('alert')).toHaveTextContent('The JSON must be a component definition: an object with shapes, params, pins, constraints')
    fireEvent.change(area, { target: { value: '{"shapes": 3}' } })
    fireEvent.click(button('Apply'))
    expect(screen.getByRole('alert')).toHaveTextContent('The JSON must be a component definition')
    fireEvent.change(area, { target: { value: 'null' } })
    fireEvent.click(button('Apply'))
    expect(screen.getByRole('alert')).toHaveTextContent('The JSON must be a component definition')
    expect(commit).not.toHaveBeenCalled()
    fireEvent.change(area, { target: { value: '{"name": "Other"}' } })
    fireEvent.click(button('Apply'))
    expect(commit).toHaveBeenCalledWith(withDefaults({ name: 'Other' })) // missing parts filled in
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('Cancel drops an edit and its problem', () => {
    show()
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }))
    fireEvent.click(button('Edit'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '{' } })
    fireEvent.click(button('Apply'))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    fireEvent.click(button('Cancel'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByLabelText('Demo.sketch.json')).toHaveTextContent('"name": "Demo"')
  })

  it('a saved component: the saved Python is edited; saving asks first, and nothing is written when the answer is no', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    show({ saved: true })
    await waitFor(() => expect(api.sketch.code).toHaveBeenCalledWith('Demo', 'metal'))
    await waitFor(() => expect(screen.getByLabelText('Qiskit Metal class')).toHaveTextContent('class Demo'))
    expect(button('Edit')).toHaveAttribute('title', 'Edit the saved code directly')
    fireEvent.click(button('Edit'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit Qiskit Metal class' }), { target: { value: 'mine' } })
    fireEvent.click(button('Save code'))
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/^Save your edits to the code\?/))
    expect(api.sketch.writeCode).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toHaveValue('mine') // still editing
  })

  it('a write that fails keeps the edit open and shows why', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.sketch.writeCode.mockRejectedValueOnce(new Error('400 Line 1: invalid syntax'))
    const { notifyCode } = show({ saved: true })
    await waitFor(() => expect(api.sketch.code).toHaveBeenCalled())
    fireEvent.click(button('Edit'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'def (' } })
    await act(async () => fireEvent.click(button('Save code')))
    expect(api.sketch.writeCode).toHaveBeenCalledWith('Demo', 'metal', 'def (')
    expect(screen.getByRole('alert')).toHaveTextContent('Line 1: invalid syntax')
    expect(screen.getByRole('textbox')).toHaveValue('def (')
    expect(notifyCode).not.toHaveBeenCalled()
  })

  it('code edited by hand is shown as on disk; going back to the generated code asks, then writes it', async () => {
    api.sketch.code.mockResolvedValue({ source: 'my own code', path: 'D:/c/demo.py', exists: true, edited: true })
    api.sketch.writeCode.mockResolvedValueOnce({ source: 'class Demo: pass', path: 'D:/c/demo.py', exists: true, edited: false })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { notifyCode } = show({ saved: true })
    expect(await screen.findByRole('note')).toHaveTextContent('This file was edited by hand, so Save in the builder leaves it alone')
    expect(screen.getByLabelText('Qiskit Metal class')).toHaveTextContent('my own code')
    fireEvent.click(button('Go back to the generated code'))
    expect(confirm).toHaveBeenCalledWith('Replace your edits with the code the drawing makes?')
    expect(api.sketch.writeCode).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    await act(async () => fireEvent.click(button('Go back to the generated code')))
    expect(api.sketch.writeCode).toHaveBeenCalledWith('Demo', 'metal', null)
    expect(notifyCode).toHaveBeenCalledWith('Demo: the generated code is back in D:/c/demo.py')
  })

  it('saving an edit of code already edited by hand does not ask again', async () => {
    api.sketch.code.mockResolvedValue({ source: 'my own code', path: 'D:/c/demo.py', exists: true, edited: true })
    const confirm = vi.spyOn(window, 'confirm')
    const { notifyCode } = show({ saved: true })
    await screen.findByRole('note')
    fireEvent.click(button('Edit'))
    expect(screen.getByRole('textbox')).toHaveValue('my own code')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my own code v2' } })
    await act(async () => fireEvent.click(button('Save code')))
    expect(confirm).not.toHaveBeenCalled()
    expect(notifyCode).toHaveBeenCalledWith('Saved your code to D:/c/demo.py')
  })

  it('a saved file that cannot be read shows the generated code', async () => {
    api.sketch.code.mockRejectedValueOnce(new Error('404 not found'))
    show({ saved: true })
    await waitFor(() => expect(api.sketch.code).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByLabelText('Qiskit Metal class')).toHaveTextContent('class Demo'))
    expect(screen.queryByRole('note')).toBeNull()
  })
})

describe('corners at a fixed number', () => {
  it('lists the coordinates that are plain numbers no relation drives; driven, zero or fixed on purpose ones are not', async () => {
    const { fixedCorners } = await import('./BuilderPanels.jsx')
    const defn = {
      params: [{ name: 'arm', value: 200 }],
      shapes: [{ name: 'stub', points: [{ id: 'p1', x: 'arm', y: '-10' }, { id: 'p2', x: '200', y: '-35' }, { id: 'p3', x: '250', y: '0' }, { id: 'p4', x: '5', y: '5' }] }],
      constraints: [{ id: 'k1', type: 'distance', a: 'p2', b: 'p3', axis: 'x', value: '50' }, { id: 'k2', type: 'fixed', a: 'p4' }],
    }
    expect(fixedCorners(defn).map((f) => `${f.point}.${f.axis}=${f.value}`)).toEqual(['p1.y=-10', 'p2.x=200', 'p2.y=-35'])
    const tied = { ...defn, constraints: [...defn.constraints, { id: 'k3', type: 'vertical', a: 'p1', b: 'p2' }] }
    expect(fixedCorners(tied).map((f) => `${f.point}.${f.axis}`)).toEqual(['p1.y', 'p2.y'])
  })
})
