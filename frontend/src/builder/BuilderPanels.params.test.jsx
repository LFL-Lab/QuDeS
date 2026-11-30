import { useMemo, useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateDetailed, withDefaults } from '../sketch/model.js'
import * as ops from '../sketch/ops.js'
import { ErrorList, MeasuredSizes, ParamsPanel, ShapePanel } from './BuilderPanels.jsx'
import { measureDims, toggleSide } from '../sketch/bind.js'

// The Parameters tab of the Component builder (ParamsPanel in builder/BuilderPanels.jsx), the list of problems in the sketch
// (ErrorList) and the Measure tool's panel (MeasuredSizes), rendered on their own around a definition held in state.
//
// Every panel edits the definition through two callbacks: `draft(defn)` previews a change while a field is typed in and
// `commit(defn)` makes it one undo step; refusals go to `notify(message)`. `ev` is the evaluation of the definition (with the
// value of every corner's rounding), as the page passes it.
//
// Parameters tab rules:
// - each parameter is a row: its name (renamed everywhere it is used; a bad or taken name is refused), its value (a plain
//   number for an Option parameter - text that is not a number keeps the old value - and a number or a formula for one that is
//   not), the Option tick (ticking an internal formula parameter makes it an option with its current value) and Delete
//   (an unused parameter goes; one in use asks first, then puts its value in the formulas so the drawing stays);
// - pointing at a row shows on the canvas what it stands for (onCue(name) / onCue(null)); clicking a row picks it, clicking it
//   again lets go (onPick), clicking or focusing a field in it picks it;
// - under each row "Drives …" lists what it drives, each a link selecting it with an x that unlinks it (the size keeps its
//   value); more than six sizes are grouped per shape ("shape1: 4 corners"); a parameter used by another parameter is listed
//   as text (nothing to select);
// - a draft started from the library shows where its parameters came from (Origin): the tool and component and the notes on
//   each parameter (helper-layer and slowness notes left out), or a sentence when none came along;
// - with no parameters, a draft started from the library without parameters says how to have them;
// - "New parameter": a name and a number; a value that is not a number, or a bad name, is refused;
// - "Options that choose sides" lists each attachment's option with a tick per side (on by default) and a link to edit it;
// - "Qiskit Metal defaults": an Option parameter can default to a design variable (blank = none).

const base = () => withDefaults({ name: 'Demo' })
const rect = (d = base(), box = [-40, -20, 40, 20]) => ops.addRect(d, ...box).defn
const evOf = (d) => {
  const { result, corners } = evaluateDetailed(d)
  return { ...result, corner: corners }
}
const pick = (shapes = [], points = [], edge = null) => ({ shapes: new Set(shapes), points: new Set(points), edge, pin: null })

let commits
let drafts
let notify
let current

function Harness({ initial, selection: sel = pick(), Panel = ParamsPanel, ...rest }) {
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
      {...rest}
    />
  )
}

const row = (name) => document.querySelector(`tr[data-param="${name}"]`)
const commitText = (label, text) => {
  const f = screen.getByLabelText(label)
  fireEvent.focus(f)
  fireEvent.change(f, { target: { value: text } })
  fireEvent.blur(f)
}

beforeEach(() => {
  commits = []
  drafts = []
  notify = vi.fn()
})
afterEach(() => vi.restoreAllMocks())

describe('ErrorList', () => {
  it('shows nothing when the sketch has no problems', () => {
    const { container } = render(<ErrorList errors={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('lists each problem with what it is on, which picks it when clicked', () => {
    const onPick = vi.fn()
    const errors = [
      { kind: 'param', id: 'w', message: 'Unknown name "q"' },
      { kind: 'point', id: 'p3', message: 'Division by zero' },
    ]
    render(<ErrorList errors={errors} onPick={onPick} />)
    const list = screen.getByRole('alert', { name: 'Problems in the sketch' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['param w: Unknown name "q"', 'point p3: Division by zero'])
    fireEvent.click(within(list).getByRole('button', { name: 'point p3' }))
    expect(onPick).toHaveBeenCalledWith(errors[1])
  })
})

describe('Parameters tab: the table', () => {
  const withParams = () => {
    let d = rect()
    d = ops.addParam(d, 'w', 80).defn
    d = ops.addParam(d, 'half', 'w/2', { exposed: false }).defn
    d = ops.setPointField(d, 'p2', 'x', 'half')
    return d
  }

  it('renaming a parameter renames it in every formula; a bad or taken name is refused; the same name does nothing', () => {
    render(<Harness initial={withParams()} />)
    commitText('Name of w', '2bad')
    expect(notify).toHaveBeenLastCalledWith('A parameter name uses letters, digits and underscores and starts with a letter')
    commitText('Name of w', 'half')
    expect(notify).toHaveBeenLastCalledWith('There is already a parameter named half')
    expect(commits).toHaveLength(0)
    commitText('Name of w', ' w ') // trimmed: the same name
    expect(commits).toHaveLength(0)
    commitText('Name of w', 'width')
    expect(current.defn.params.map((p) => [p.name, p.value])).toEqual([['width', 80], ['half', 'width/2']])
  })

  it('an Option parameter takes numbers only (other text keeps its value); an internal one takes a formula', () => {
    render(<Harness initial={withParams()} />)
    const w = screen.getByLabelText('Value of w')
    expect(w).toHaveAttribute('title', 'Micrometers')
    expect(screen.getByLabelText('Value of half')).toHaveAttribute('title', 'A number or a formula')
    fireEvent.focus(w)
    fireEvent.change(w, { target: { value: 'abc' } })
    expect(drafts.at(-1).params[0].value).toBe(80) // previewed with the old value
    fireEvent.change(w, { target: { value: '100' } })
    expect(drafts.at(-1).params[0].value).toBe(100)
    fireEvent.blur(w)
    expect(current.defn.params[0].value).toBe(100)
    commitText('Value of half', 'w/4')
    expect(current.defn.params[1].value).toBe('w/4')
    commitText('Value of half', '7')
    expect(current.defn.params[1].value).toBe(7) // a number typed is stored as a number
  })

  it('a formula with a problem says so on its value field', () => {
    let d = withParams()
    d = ops.setParam(d, 'half', { value: 'nope*2' })
    render(<Harness initial={d} />)
    expect(screen.getByLabelText('Value of half')).toHaveAttribute('title', 'This formula has a problem')
  })

  it('ticking Option on an internal parameter makes it an option with its current value; unticking keeps its value', () => {
    render(<Harness initial={withParams()} />)
    fireEvent.click(screen.getByLabelText('half is an option'))
    expect(current.defn.params[1]).toMatchObject({ exposed: true, value: 40 })
    fireEvent.click(screen.getByLabelText('w is an option'))
    expect(current.defn.params[0]).toMatchObject({ exposed: false, value: 80 })
  })

  it('an unused parameter is deleted at once; one in use asks, and nothing changes when the answer is no', () => {
    let d = withParams()
    d = ops.addParam(d, 'spare', 3).defn
    render(<Harness initial={d} />)
    expect(screen.getByLabelText('Delete spare')).toHaveAttribute('title', 'Delete')
    fireEvent.click(screen.getByLabelText('Delete spare'))
    expect(current.defn.params.map((p) => p.name)).toEqual(['w', 'half'])
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    expect(screen.getByLabelText('Delete half')).toHaveAttribute('title', 'Used in 1 formula(s): deleting puts its value in them')
    fireEvent.click(screen.getByLabelText('Delete half'))
    expect(confirm).toHaveBeenCalledWith('half is used in 1 formula. Remove it and put its value (40) in them? The drawing stays as it is.')
    expect(current.defn.params).toHaveLength(2)
    confirm.mockReturnValue(true)
    fireEvent.click(screen.getByLabelText('Delete half'))
    expect(current.defn.params.map((p) => p.name)).toEqual(['w'])
    expect(current.defn.shapes[0].points[1].x).toBe('40')
  })

  it('pointing at a row cues it on the canvas; clicking picks it and clicking again lets go; a field in it picks it', () => {
    const onCue = vi.fn()
    const onPick = vi.fn()
    const { rerender } = render(<Harness initial={withParams()} onCue={onCue} onPick={onPick} />)
    fireEvent.mouseEnter(row('w'))
    expect(onCue).toHaveBeenLastCalledWith('w')
    fireEvent.mouseLeave(row('w'))
    expect(onCue).toHaveBeenLastCalledWith(null)
    fireEvent.click(row('w'))
    expect(onPick).toHaveBeenLastCalledWith('w')
    rerender(<Harness initial={withParams()} onCue={onCue} onPick={onPick} picked="w" />)
    expect(row('w')).toHaveAttribute('aria-selected', 'true')
    expect(row('w')).toHaveClass('bp-param-picked')
    fireEvent.click(row('w'))
    expect(onPick).toHaveBeenLastCalledWith(null)
    fireEvent.click(screen.getByLabelText('Value of w'))
    expect(onPick).toHaveBeenLastCalledWith('w')
    fireEvent.focus(screen.getByLabelText('Name of half'))
    expect(onPick).toHaveBeenLastCalledWith('half')
  })

  it('what a parameter drives: sizes are links that select them, another parameter is named as text', () => {
    render(<Harness initial={withParams()} />)
    const drivesOfW = row('w').nextSibling
    expect(drivesOfW).toHaveTextContent('Drives parameter half')
    expect(within(drivesOfW).queryByRole('button', { name: 'parameter half' })).toBeNull()
    const drivesOfHalf = row('half').nextSibling
    fireEvent.click(within(drivesOfHalf).getByRole('button', { name: 'p2 x' }))
    expect([...current.selection.shapes]).toEqual(['s1'])
    expect([...current.selection.points]).toEqual(['p2'])
  })

  it('more than six sizes are grouped per shape, and the x lets go of all of them at once', () => {
    let d = rect()
    d = ops.addParam(d, 'g', 2).defn
    // all eight coordinates of the rectangle use g (the constraints are dropped so every one is free)
    d = { ...d, constraints: [] }
    for (const [pid, x, y] of [['p1', '-40-g', '-20-g'], ['p2', '40+g', '-20-g'], ['p3', '40+g', '20+g'], ['p4', '-40-g', '20+g']]) {
      d = ops.setPointField(ops.setPointField(d, pid, 'x', x), pid, 'y', y)
    }
    d = ops.addPin(d, { name: 'a', x: 'g' }).defn
    render(<Harness initial={d} />)
    const drives = row('g').nextSibling
    expect(within(drives).getByRole('button', { name: 'shape1: 4 corners' })).toBeInTheDocument()
    expect(within(drives).getByRole('button', { name: 'pin a x' })).toBeInTheDocument()
    fireEvent.click(within(drives).getByRole('button', { name: 'shape1: 4 corners' }))
    expect([...current.selection.points].sort()).toEqual(['p1', 'p2', 'p3', 'p4'])
    const unlink = screen.getByLabelText('Stop g driving shape1: 4 corners')
    expect(unlink).toHaveAttribute('title', 'g no longer drives shape1: 4 corners: they keep the sizes they have as plain numbers')
    fireEvent.click(unlink)
    expect(current.defn.shapes[0].points.map((p) => [p.x, p.y])).toEqual([['-40-2', '-20-2'], ['40+2', '-20-2'], ['40+2', '20+2'], ['-40-2', '20+2']]) // its value put in its place
    expect(current.defn.pins[0].x).toBe('g') // the pin is still driven
  })

  it('a parameter without a value cannot be unlinked from what it drives', () => {
    let d = rect()
    d = ops.addParam(d, 'q', 'missing + 1', { exposed: false }).defn
    d = ops.setPointField(d, 'p1', 'y', 'q')
    render(<Harness initial={d} />)
    expect(screen.getByLabelText('Stop q driving p1 y')).toBeDisabled()
  })

  it('a parameter that drives nothing says so', () => {
    render(<Harness initial={ops.addParam(rect(), 'lonely', 1).defn} />)
    expect(row('lonely').nextSibling).toHaveTextContent('Drives nothing yet')
  })
})

describe('Parameters tab: where the parameters came from', () => {
  it('a draft started from the library names the tool and component and lists the notes, without the helper-layer ones', () => {
    const origin = { tool: 'gdsfactory', component: 'straight', notes: ['length: drives the length', 'a helper layer was added', 'the builder may be slow here'] }
    render(<Harness initial={rect()} origin={origin} />)
    const note = screen.getByRole('note', { name: 'Parameters from the library' })
    expect(note).toHaveTextContent('From gdsfactory straight')
    expect(within(note).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['length: drives the length'])
  })

  it('no notes: none of the parameters came along; an unknown tool is named as it is', () => {
    render(<Harness initial={rect()} origin={{ tool: 'klayout', component: 'X' }} />)
    const note = screen.getByRole('note', { name: 'Parameters from the library' })
    expect(note).toHaveTextContent('From klayout X')
    expect(note).toHaveTextContent('None of its parameters move the drawing in proportion, so none came along.')
  })

  it('with no parameters: a hint, and for a draft started from the library, how to have them', () => {
    const { unmount } = render(<Harness initial={rect()} />)
    expect(screen.getByText(/^No parameters yet\./)).not.toHaveTextContent('start from it again')
    unmount()
    render(<Harness initial={{ ...rect(), description: 'Started from Qiskit Metal TransmonPocket' }} />)
    expect(screen.getByText(/^No parameters yet\./)).toHaveTextContent('start from it again (From library) to have them')
  })
})

describe('Parameters tab: a new parameter', () => {
  it('Add is disabled without a name; a value that is not a number or a bad name is refused; a good one is added as an option', () => {
    render(<Harness initial={rect()} />)
    const form = within(screen.getByRole('form', { name: 'New parameter' }))
    expect(form.getByRole('button', { name: 'Add' })).toBeDisabled()
    fireEvent.change(form.getByLabelText('New parameter name'), { target: { value: 'gap' } })
    fireEvent.change(form.getByLabelText('New parameter value'), { target: { value: 'ten' } })
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect(notify).toHaveBeenLastCalledWith('The value must be a number')
    fireEvent.change(form.getByLabelText('New parameter value'), { target: { value: '' } })
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect(notify).toHaveBeenLastCalledWith('The value must be a number')
    fireEvent.change(form.getByLabelText('New parameter name'), { target: { value: 'my gap' } })
    fireEvent.change(form.getByLabelText('New parameter value'), { target: { value: '12.5' } })
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect(notify).toHaveBeenLastCalledWith('A parameter name uses letters, digits and underscores and starts with a letter')
    expect(commits).toHaveLength(0)
    fireEvent.change(form.getByLabelText('New parameter name'), { target: { value: ' gap ' } })
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect(current.defn.params).toEqual([expect.objectContaining({ name: 'gap', value: 12.5, exposed: true })])
    expect(form.getByLabelText('New parameter name')).toHaveValue('') // the form starts again
    expect(form.getByLabelText('New parameter value')).toHaveValue('10')
  })

  it('without a selection it says how to choose a size to drive', () => {
    render(<Harness initial={rect()} />)
    expect(screen.getByText(/nothing yet - select a side, corner or circle on the canvas/)).toBeInTheDocument()
  })

  it('a size chosen to drive fills in a free name from it; a name typed is kept', () => {
    const d = ops.addParam(rect(), 'shape1_width', 1).defn
    render(<Harness initial={d} selection={pick(['s1'])} />)
    const form = within(screen.getByRole('form', { name: 'New parameter' }))
    fireEvent.click(form.getByRole('button', { name: 'New parameter drives' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'shape1 width (80)' }))
    expect(form.getByLabelText('New parameter name')).toHaveValue('shape1_width_2') // shape1_width is taken
    expect(form.getByLabelText('New parameter value')).toHaveValue('80')
    expect(form.getByRole('button', { name: 'Add, driving shape1 width' })).toBeInTheDocument()
    fireEvent.change(form.getByLabelText('New parameter name'), { target: { value: 'pad' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'shape1 height (40)' }))
    expect(form.getByLabelText('New parameter name')).toHaveValue('pad')
    expect(form.getByRole('button', { name: 'Add, driving 2 sizes' })).toBeInTheDocument()
  })

  it('what stays when it changes can be chosen while it is made - an end of the side or its middle - and changed later', () => {
    render(<Harness initial={rect()} selection={pick(['s1'])} />)
    const form = within(screen.getByRole('form', { name: 'New parameter' }))
    expect(form.queryByLabelText('What stays when the new parameter changes')).toBeNull() // nothing driven yet
    fireEvent.click(form.getByRole('button', { name: 'New parameter drives' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'shape1 width (80)' }))
    const stays = form.getByLabelText('What stays when the new parameter changes')
    expect([...stays.options].map((o) => o.textContent)).toEqual(['grows either way', 'grows to the right', 'grows both ways', 'grows to the left'])
    fireEvent.change(stays, { target: { value: 'mid' } })
    fireEvent.change(form.getByLabelText('New parameter name'), { target: { value: 'pad_w' } })
    fireEvent.click(form.getByRole('button', { name: 'Add, driving shape1 width' }))
    const c = current.defn.constraints.find((k) => k.type === 'distance' && String(k.value).replace('-', '') === 'pad_w')
    expect(ops.distanceKeep(c)).toBe('mid')
    expect(screen.getAllByLabelText(/^What stays when .* changes$/).find((s) => s !== stays)).toHaveValue('mid') // the picker under the row
  })

  it('what stays when it changes can be chosen while it is made - the right end stays and the left one moves', () => {
    render(<Harness initial={rect()} selection={pick(['s1'])} />)
    const form = within(screen.getByRole('form', { name: 'New parameter' }))
    fireEvent.click(form.getByRole('button', { name: 'New parameter drives' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'shape1 width (80)' }))
    fireEvent.change(form.getByLabelText('What stays when the new parameter changes'), { target: { value: 'high' } })
    fireEvent.click(form.getByRole('button', { name: 'Add, driving shape1 width' }))
    const name = current.defn.params.at(-1).name
    const c = current.defn.constraints.find((k) => k.type === 'distance' && String(k.value).replace('-', '') === name)
    const ev = evOf(current.defn)
    const keep = ops.distanceKeep(c)
    const other = keep === c.a ? c.b : c.a
    expect(ev.points[keep][0]).toBeGreaterThan(ev.points[other][0]) // the end that stays is the right one
  })

  it('a size in the Shape tab: what stays is chosen before its parameter is made - the four sides of a square keep its middle', () => {
    vi.spyOn(window, 'prompt').mockReturnValue('side')
    const sel = [0, 1, 2, 3].reduce((s, index) => toggleSide(s, { sid: 's1', index }), pick([]))
    render(<Harness initial={rect()} selection={sel} Panel={ShapePanel} />)
    const sides = 'What stays when Length of the 4 selected sides changes'
    expect([...screen.getByLabelText(sides).options].map((o) => o.textContent)).toEqual(['grows either way', 'grows right / up', 'grows both ways', 'grows left / down'])
    fireEvent.change(screen.getByLabelText(sides), { target: { value: 'mid' } })
    fireEvent.change(screen.getByLabelText('Parameter for Length of the 4 selected sides'), { target: { value: '\u0000new' } })
    const d = ops.setParam(current.defn, 'side', { value: 100 })
    const kept = d.constraints.filter((k) => k.type === 'distance')
    expect(kept.map((k) => ops.distanceKeep(k))).toEqual(['mid', 'mid'])
    const p = evOf(d).points
    expect([p.p1, p.p3]).toEqual([[-50, -50], [50, 50]]) // a 100 square about the middle the 80 x 40 rectangle had
    expect(screen.queryByLabelText(sides)).toBeNull() // driven now: changed under the parameter
  })
})

describe('Parameters tab: attachments and Qiskit Metal defaults', () => {
  const withClaw = () => {
    let d = rect()
    d = rect(d, [60, -10, 80, 10])
    d = ops.addParam(d, 'claw_w', 20).defn
    d = ops.setPointField(d, 'p6', 'x', '60 + claw_w')
    const a = ops.addAttach(d, ['s2'], evOf(d), 'claw')
    d = ops.addSite(a.defn, a.shapeId)
    d = ops.setSiteValue(d, 's3', 1, 'claw_w', 5).defn
    return d
  }

  it('lists each attachment option with a tick per side (on by default) and a link to edit it', () => {
    const onShowShape = vi.fn()
    render(<Harness initial={withClaw()} onShowShape={onShowShape} />)
    const group = within(screen.getByRole('group', { name: 'Options that choose sides' }))
    expect(group.getByText('claw_sides')).toBeInTheDocument()
    expect(group.getByText('(shape2)')).toBeInTheDocument()
    expect(group.getByLabelText('claw_sides: east on by default')).toBeChecked()
    expect(group.getByLabelText('claw_sides: north on by default')).not.toBeChecked()
    fireEvent.click(group.getByLabelText('claw_sides: north on by default'))
    expect(current.defn.shapes[2].sites[1].on).toBe(true)
    fireEvent.click(group.getByRole('button', { name: 'edit claw' }))
    expect([...current.selection.shapes]).toEqual(['s3'])
    expect(onShowShape).toHaveBeenCalled()
  })

  it('a parameter of each side its own says which side it is and what the others have', () => {
    render(<Harness initial={withClaw()} />)
    expect(screen.getByLabelText('claw_w on each side')).toHaveTextContent('On the side east of claw; the other sides have their own: north 5.')
  })

  it('an Option parameter can default to a design variable; a blank default is none', () => {
    let d = ops.addParam(rect(), 'cpw', 10).defn
    d = ops.addParam(d, 'inner', 2, { exposed: false }).defn
    render(<Harness initial={d} />)
    expect(screen.queryByLabelText('Metal default of inner')).toBeNull() // only options have one
    commitText('Metal default of cpw', ' cpw_width ')
    expect(current.defn.params[0].metal_default).toBe('cpw_width')
    commitText('Metal default of cpw', '  ')
    expect(current.defn.params[0].metal_default).toBeNull()
  })
})

describe('Measured distance', () => {
  const two = () => rect(rect(), [60, -10, 80, 10])
  const corner = (pid) => ({ kind: 'vertex', pid })
  const edge = (sid, index) => ({ kind: 'edge', sid, index })

  it('a measurement that cannot be a parameter says why; the x closes the panel', () => {
    const onClose = vi.fn()
    render(<Harness initial={two()} Panel={MeasuredSizes} measured={[{ fa: edge('s1', 1), fb: edge('s2', 0) }]} onClose={onClose} />)
    expect(screen.getByRole('group', { name: 'Measured distance' })).toHaveTextContent('These two sides are not parallel, so there is no one distance between them.')
    fireEvent.click(screen.getByLabelText('Close the measured distance'))
    expect(onClose).toHaveBeenCalled()
  })

  it('two corners offer the distance across, up and straight, each to drive with a parameter', () => {
    render(<Harness initial={two()} Panel={MeasuredSizes} measured={[{ fa: corner('p2'), fb: corner('p5') }]} />)
    expect(screen.getByLabelText('Parameter for Across (x): shape1 corner p2 → shape2 corner p5')).toBeInTheDocument()
    expect(screen.getByLabelText('Parameter for Up (y): shape1 corner p2 → shape2 corner p5')).toBeInTheDocument()
    expect(screen.getByLabelText('Parameter for Straight: shape1 corner p2 → shape2 corner p5')).toBeInTheDocument()
    expect(screen.queryByText(/One parameter for every distance measured/)).toBeNull()
  })

  it('measured more than once, one parameter can drive all of them (the larger way for two corners)', () => {
    vi.spyOn(window, 'prompt').mockReturnValue('gap')
    const measured = [
      { fa: edge('s1', 1), fb: edge('s2', 3) }, // the 20 um gap between the facing sides
      { fa: corner('p1'), fb: corner('p3') }, // 80 across, 40 up: across is the larger (the gap and shape1's width, one parameter)
    ]
    render(<Harness initial={two()} Panel={MeasuredSizes} measured={measured} />)
    const all = screen.getByLabelText('Parameter for All 2 measured distances')
    expect(screen.getByRole('heading', { name: 'The last one' })).toBeInTheDocument()
    fireEvent.change(all, { target: { value: '\u0000new' } })
    expect(window.prompt).toHaveBeenCalledWith('Name of the parameter for All 2 measured distances', 'gap')
    expect(current.defn.params).toEqual([expect.objectContaining({ name: 'gap', value: 20 })])
    expect(current.defn.constraints.filter((c) => c.type === 'distance' && /gap/.test(c.value))).toHaveLength(2)
  })
})

describe('sizes by condition on a parameter', () => {
  const three = () => {
    let d = ops.addParam(base(), 'span', 20, { exposed: true }).defn
    d = ops.addParam(d, 'island', 60, { exposed: true }).defn
    d = ops.addParam(d, 'outer', 90).defn
    return d
  }
  const table = () => within(screen.getByRole('group', { name: 'Sizes by condition on span' }))
  const set = (label, value) => fireEvent.change(table().getByLabelText(label), { target: { value } })

  it('the table on the parameter that decides: a row per range (min, max, < ≤ =), a column per parameter it sets', () => {
    render(<Harness initial={three()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sizes by condition on span' }))
    expect(table().queryByRole('button', { name: /Add row/ })).toBeNull() // first: what it sets
    set('Add a parameter that span sets', 'island')
    set('Add a parameter that span sets', 'outer')
    expect(table().getByLabelText('island otherwise')).toHaveValue('60')
    // 4 ≤ span ≤ 12 | 12 < span ≤ 24 (the next row starts where the last ended) | span = 40 | span < 2 (no min)
    const addRow = () => fireEvent.click(table().getByRole('button', { name: /Add row/ }))
    addRow()
    expect(table().getByLabelText('Row 1 min')).toHaveValue('20') // the first starts at its value now
    set('Row 1 min', '4')
    set('Row 1 max', '12')
    addRow()
    expect(table().getByLabelText('Row 2 min')).toHaveValue('12')
    expect(table().getByLabelText('Row 2 min comparison')).toHaveValue('<')
    set('Row 2 max', '24')
    addRow()
    addRow()
    set('Row 3 max comparison', '==')
    expect(table().queryByLabelText('Row 3 min')).toBeNull() // = is one value
    set('Row 3 value', '40')
    set('Row 4 min', '')
    set('Row 4 max comparison', '<')
    set('Row 4 max', '2')
    for (const [i, a, b] of [[1, '30', '50'], [2, '45', '70'], [3, '80', ''], [4, '1', '1']]) {
      set(`island in row ${i}`, a)
      set(`outer in row ${i}`, b)
    }
    expect(table().getByText('span is 20 now, so row 2 is used.')).toBeInTheDocument()
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    const value = (n) => current.defn.params.find((p) => p.name === n)
    expect(value('island')).toMatchObject({ value: 'when(4 <= span <= 12, 30, 12 < span <= 24, 45, span == 40, 80, span < 2, 1, 60)', exposed: false })
    expect(value('outer').value).toBe('when(4 <= span <= 12, 50, 12 < span <= 24, 70, span < 2, 1, 90)') // empty: that row does not set it
    expect(notify).toHaveBeenLastCalledWith('island, outer follow span now, so they are no longer an option of the component - set span instead')
  })

  it('a parameter that follows opens the table of the one it follows; taking it out keeps its value now', () => {
    let d = three()
    d = ops.setParam(d, 'island', { value: 'when(4 <= span <= 12, 30, span > 12, 45, 60)', exposed: false })
    d = ops.setParam(d, 'outer', { value: 'tiers(span, 1, 10, 2)' })
    render(<Harness initial={d} />)
    fireEvent.click(screen.getByRole('button', { name: 'island follows span: its conditions' }))
    expect(['Row 1 min', 'Row 1 max', 'Row 2 min', 'Row 2 max', 'island in row 2', 'outer in row 3'].map((l) => table().getByLabelText(l).value))
      .toEqual(['4', '12', '12', '', '45', '2'])
    expect(table().getByLabelText('Row 2 min comparison')).toHaveValue('<') // span > 12
    fireEvent.click(table().getByRole('button', { name: 'outer no longer follows span' }))
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    expect(current.defn.params.find((p) => p.name === 'outer').value).toBe(2) // span 20 is past 10: it was 2
    expect(current.defn.params.find((p) => p.name === 'island').value).toBe('when(4 <= span <= 12, 30, span > 12, 45, 60)')
  })

  it('refuses a row with no limits, limits that are no range, a cell that is not a number and a loop; a new parameter can be a column', () => {
    let d = three()
    d = ops.setParam(d, 'span', { value: 'island * 2', exposed: false })
    render(<Harness initial={d} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sizes by condition on span' }))
    vi.spyOn(window, 'prompt').mockReturnValue('pad')
    set('Add a parameter that span sets', '\u0000new')
    set('Add a parameter that span sets', 'island')
    fireEvent.click(table().getByRole('button', { name: /Add row/ }))
    set('Row 1 min', '')
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    expect(notify).toHaveBeenLastCalledWith('Row 1: give a min, a max or both')
    set('Row 1 min', '20')
    set('Row 1 min comparison', '<')
    set('Row 1 max comparison', '<')
    set('Row 1 max', '10')
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    expect(notify).toHaveBeenLastCalledWith('Row 1: No value is 20 < span < 10')
    set('Row 1 max', '30')
    set('pad in row 1', 'x')
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    expect(notify).toHaveBeenLastCalledWith('pad in row 1 is not a number')
    set('pad in row 1', '7')
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    expect(notify).toHaveBeenLastCalledWith('These cannot follow span: span depends on one of them')
    fireEvent.click(table().getByRole('button', { name: 'island no longer follows span' }))
    fireEvent.click(table().getByRole('button', { name: 'Apply' }))
    expect(current.defn.params.find((p) => p.name === 'pad')).toMatchObject({ value: 'when(20 < span < 30, 7, 0)', exposed: false })
  })
})
describe('an option limited to a list of values', () => {
  const one = () => ops.addParam(base(), 'stub_len', 150, { exposed: true }).defn
  const type = (el, t) => {
    fireEvent.focus(el)
    fireEvent.change(el, { target: { value: t } })
    fireEvent.blur(el)
  }
  const add = (v, enter = false) => {
    fireEvent.change(screen.getByLabelText('New value of stub_len'), { target: { value: v } })
    if (enter) fireEvent.keyDown(screen.getByLabelText('New value of stub_len'), { key: 'Enter' })
    else fireEvent.click(screen.getByRole('button', { name: 'stub_len: add the value' }))
  }
  const chips = () => [...within(screen.getByRole('group', { name: 'Values of stub_len' })).queryAllByRole('button', { name: /^Remove / })].map((b) => b.getAttribute('aria-label').split(' ')[1])
  const param = () => current.defn.params[0]

  it('values are added one at a time (Add value or Enter), in order; the value is kept one of them (the nearest)', () => {
    render(<Harness initial={one()} />)
    expect(within(screen.getByRole('group', { name: 'Values of stub_len' })).getByText('any')).toBeInTheDocument()
    add('300')
    expect(chips()).toEqual(['300'])
    expect('choices' in param()).toBe(false) // one value: waits for a second
    expect(screen.getByText(/add one more/)).toBeInTheDocument()
    add('100', true)
    expect(param()).toMatchObject({ choices: [100, 300], value: 100 })
    expect(notify).toHaveBeenLastCalledWith('stub_len is 100 now, the nearest of its values')
    add('180')
    expect(chips()).toEqual(['100', '180', '300'])
    expect(param().choices).toEqual([100, 180, 300])
    type(screen.getByLabelText('Value of stub_len'), '250') // not one of them: kept
    expect(param().value).toBe(100)
    type(screen.getByLabelText('Value of stub_len'), '300')
    expect(param().value).toBe(300)
  })

  it('refuses a value that is not a number or is there already; x takes one out; unticking Option drops the list', () => {
    render(<Harness initial={one()} />)
    add('wide')
    expect(notify).toHaveBeenLastCalledWith('A value of stub_len is a number')
    add('150')
    add('250')
    add('150')
    expect(notify).toHaveBeenLastCalledWith('150 is a value of stub_len already')
    add('350')
    fireEvent.click(screen.getByRole('button', { name: 'Remove 250 from the values of stub_len' }))
    expect(param().choices).toEqual([150, 350])
    fireEvent.click(screen.getByRole('button', { name: 'Remove 350 from the values of stub_len' }))
    expect('choices' in param()).toBe(false) // one left: any value again, the one shown until a second is added
    expect(chips()).toEqual(['150'])
    add('250')
    expect(param().choices).toEqual([150, 250])
    fireEvent.click(screen.getByLabelText('stub_len is an option'))
    expect(param().choices).toBeUndefined()
    expect(screen.queryByRole('group', { name: 'Values of stub_len' })).toBeNull()
  })
})
describe('what a gap between two shapes moves', () => {
  it('is said with the shapes: which one moves, or both by half', () => {
    let d = rect(rect(), [60, -10, 80, 10])
    d = ops.addParam(d, 'gap', 20).defn
    d = measureDims(d, evOf(d), { kind: 'edge', sid: 's1', index: 1 }, { kind: 'edge', sid: 's2', index: 3 }).dims[0].apply(d, 'gap').defn
    render(<Harness initial={d} />)
    const keep = screen.getByLabelText(/What stays when .* changes/)
    expect([...keep.options].map((o) => o.textContent)).toEqual(['shape2 moves', 'both move by half', 'shape1 moves'])
    expect(keep).toHaveDisplayValue('shape2 moves')
  })
})
describe('sides picked on several shapes', () => {
  it('are offered to a new parameter: all of them as one size, or each', () => {
    const d = rect(rect(), [60, -10, 80, 10])
    const sel = [['s1', 1], ['s2', 3]].reduce((s, [sid, index]) => toggleSide(s, { sid, index }), pick([]))
    render(<Harness initial={d} selection={sel} />)
    const form = within(screen.getByRole('form', { name: 'New parameter' }))
    fireEvent.click(form.getByRole('button', { name: 'New parameter drives' }))
    const boxes = screen.getAllByRole('checkbox').map((b) => b.closest('label')?.textContent ?? '')
    expect(boxes.some((t) => t.startsWith('Length of the 2 selected sides'))).toBe(true)
    expect(boxes.some((t) => t.startsWith('shape1 side p2–p3'))).toBe(true)
    expect(boxes.some((t) => t.startsWith('Gap between them (x)'))).toBe(true)
  })
})
describe('a size one end of which a gap places', () => {
  it('cannot grow both ways: the parameter is made all the same, that size grows the way it can and is named', () => {
    // a pad (s1) and an island (s2) in it, the island's left side 2 from the pad's (a gap)
    let d = ops.addRect(base(), 0, -20, 40, 20).defn
    d = ops.addRect(d, 2, -15, 38, 15).defn
    d = ops.addParam(d, 'gap', 2).defn
    d = measureDims(d, evOf(d), { kind: 'edge', sid: 's1', index: 3 }, { kind: 'edge', sid: 's2', index: 3 }).dims[0].apply(d, 'gap').defn
    const sel = [0, 1, 2, 3].reduce((s, index) => toggleSide(s, { sid: 's2', index }), pick([]))
    render(<Harness initial={d} selection={sel} />)
    const form = within(screen.getByRole('form', { name: 'New parameter' }))
    fireEvent.click(form.getByRole('button', { name: 'New parameter drives' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^Length of the 4 selected sides/ }))
    fireEvent.change(form.getByLabelText('What stays when the new parameter changes'), { target: { value: 'mid' } })
    fireEvent.change(form.getByLabelText('New parameter name'), { target: { value: 'side' } })
    fireEvent.change(form.getByLabelText('New parameter value'), { target: { value: '30' } })
    fireEvent.click(form.getByRole('button', { name: /^Add, driving/ }))
    expect(current.defn.params.map((p) => p.name)).toEqual(['gap', 'side'])
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/^shape2 width grows the way it can: one end is placed by something else/))
    const p = evOf(current.defn).points
    expect([p.p5[0], p.p6[0]]).toEqual([2, 32]) // its left side stays 2 from the pad's; it grows to the right
    expect((p.p5[1] + p.p8[1]) / 2).toBeCloseTo(0) // its height grows both ways
    expect(p.p8[1] - p.p5[1]).toBeCloseTo(30)
  })
})
