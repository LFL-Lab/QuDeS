import { useMemo, useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateDetailed, withDefaults } from '../sketch/model.js'
import * as ops from '../sketch/ops.js'
import { ShapePanel, boxOfShapes } from './BuilderPanels.jsx'

// The Shape tab of the Component builder (ShapePanel in builder/BuilderPanels.jsx), rendered on its own around a definition
// held in state. It shows what is selected on the canvas and edits it through `draft` (a preview while typing) and `commit`
// (one undo step); refusals go to `notify`.
//
// - Nothing selected: "Nothing drawn yet" for an empty drawing, else a list of the shapes (kind, layer) to pick from.
// - One shape: its name (letters, digits and underscores; unique), its layer (metal, gap, helper), Make attachment, Repeat and
//   Delete; then by kind: a circle's center and radius, a path's width, a repeat's count and step (with a link to the shape
//   it copies), an attachment's option, parts, pins, sides and values of each side's own, a boolean's operation, A / B shapes
//   and rounded corners. A polygon or path has a corner table: x and y (a coordinate a constraint drives is read-only and
//   shows where it is), fillet and chamfer (not at the two ends of a path), and buttons to fillet / chamfer the selected
//   corners, fillet every corner, or make the selected rounded ones sharp again.
// - A shape inside an attachment links to it; a shape inside a boolean says whether it is A or B, links to the boolean and can
//   be taken out of it. Selected corners of a combined shape offer to round the combined result there.
// - Several shapes (Shift-click): a list of them, Make attachment, the selected corners of them all, Combine (A is the
//   biggest to start with; Unite, A − B, B − A, Overlap, Either not both), Connect for two circles, the gaps between two
//   polygons and the sizes they have in common.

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

function Harness({ initial, selection: sel = pick(), onConnect = () => {} }) {
  const [defn, setDefn] = useState(initial)
  const [selection, setSelection] = useState(sel)
  const ev = useMemo(() => evOf(defn), [defn])
  current = { defn, selection }
  return (
    <ShapePanel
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
      onConnect={onConnect}
    />
  )
}

const commitText = (label, text) => {
  const f = screen.getByLabelText(label)
  fireEvent.focus(f)
  fireEvent.change(f, { target: { value: text } })
  fireEvent.blur(f)
}
const typeText = (label, text) => {
  const f = screen.getByLabelText(label)
  fireEvent.focus(f)
  fireEvent.change(f, { target: { value: text } })
}
const shapeOf = (sid) => current.defn.shapes.find((s) => s.id === sid)
const button = (name) => screen.getByRole('button', { name })

beforeEach(() => {
  commits = []
  drafts = []
  notify = vi.fn()
})
afterEach(() => vi.restoreAllMocks())

describe('Shape tab: nothing selected', () => {
  it('an empty drawing says to draw something', () => {
    render(<Harness initial={base()} />)
    expect(screen.getByRole('region', { name: 'Shape' })).toHaveTextContent('Nothing drawn yet.')
  })

  it('otherwise lists the shapes with their kind and layer; clicking one selects it', () => {
    render(<Harness initial={ops.addCircle(rect(), 0, 0, 5, 'gap').defn} />)
    const items = within(screen.getByRole('region', { name: 'Shape' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(['shape1 polygon, metal', 'circle1 circle, gap'])
    fireEvent.click(button('circle1'))
    expect([...current.selection.shapes]).toEqual(['s2'])
  })
})

describe('Shape tab: one shape', () => {
  it('a name must be a valid, unused name', () => {
    render(<Harness initial={rect(rect(), [60, -10, 80, 10])} selection={pick(['s1'])} />)
    expect(screen.getByRole('region', { name: 'Shape shape1' })).toBeInTheDocument()
    commitText('Shape name', 'pad 1')
    expect(notify).toHaveBeenLastCalledWith('A shape name uses letters, digits and underscores')
    commitText('Shape name', 'shape2')
    expect(notify).toHaveBeenLastCalledWith('There is already a shape named shape2')
    expect(commits).toHaveLength(0)
    commitText('Shape name', ' pad ')
    expect(shapeOf('s1').name).toBe('pad')
  })

  it("the layer can be metal, gap or helper; on a part spanning both chips, also the facing chip's", () => {
    const { unmount } = render(<Harness initial={rect()} selection={pick(['s1'])} />)
    const layer = screen.getByLabelText('Shape layer')
    expect([...layer.options].map((o) => o.value)).toEqual(['metal', 'gap', 'helper'])
    fireEvent.change(layer, { target: { value: 'gap' } })
    expect(shapeOf('s1').layer).toBe('gap')
    unmount()
    render(<Harness initial={{ ...rect(), flip_chip: true }} selection={pick(['s1'])} />)
    expect([...screen.getByLabelText('Shape layer').options].map((o) => o.value)).toEqual(['metal', 'gap', 'facing_metal', 'facing_gap', 'helper'])
  })

  it('a GDS layer of its own: layer or layer/datatype, empty for the standard one; anything else is refused', () => {
    render(<Harness initial={rect()} selection={pick(['s1'])} />)
    const gds = screen.getByLabelText('Shape GDS layer')
    const type = (t) => {
      fireEvent.focus(gds)
      fireEvent.change(gds, { target: { value: t } })
      fireEvent.blur(gds)
    }
    type('20')
    expect(shapeOf('s1').gds).toBe('20/0')
    type('21 / 3')
    expect(shapeOf('s1').gds).toBe('21/3')
    type('metal')
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/layer number/))
    expect(shapeOf('s1').gds).toBe('21/3')
    type('')
    expect('gds' in shapeOf('s1')).toBe(false)
  })

  it('Delete removes the shape with its constraints and clears the selection', () => {
    render(<Harness initial={rect(rect(), [60, -10, 80, 10])} selection={pick(['s1'], ['p1'])} />)
    fireEvent.click(button('Delete'))
    expect(current.defn.shapes.map((s) => s.id)).toEqual(['s2'])
    expect(current.defn.constraints.every((c) => !['p1', 'p2', 'p3', 'p4'].includes(c.a))).toBe(true)
    expect(current.selection.shapes.size).toBe(0)
    expect(current.selection.points.size).toBe(0)
  })

  it('a circle: center and radius preview while typed and commit when left', () => {
    render(<Harness initial={ops.addCircle(base(), 0, 0, 5).defn} selection={pick(['s1'])} />)
    typeText('Circle r', '7')
    expect(drafts.at(-1).shapes[0].r).toBe('7')
    fireEvent.blur(screen.getByLabelText('Circle r'))
    expect(shapeOf('s1').r).toBe('7')
    commitText('Circle cx', 'w')
    expect(shapeOf('s1').cx).toBe('w')
    typeText('Circle cy', '3')
    expect(drafts.at(-1).shapes[0].cy).toBe('3')
    expect(screen.queryByRole('heading', { name: 'Corners' })).toBeNull() // a circle has no corners
  })

  it('a path: its width, and its two ends cannot be rounded', () => {
    render(<Harness initial={ops.addPath(base(), [[0, 0], [10, 0], [10, 10]], 4).defn} selection={pick(['s1'])} />)
    typeText('Path width', '6')
    expect(drafts.at(-1).shapes[0].width).toBe('6')
    fireEvent.blur(screen.getByLabelText('Path width'))
    expect(shapeOf('s1').width).toBe('6')
    expect(screen.getByLabelText('p1 fillet')).toBeDisabled()
    expect(screen.getByLabelText('p1 fillet')).toHaveAttribute('title', 'The ends of a path are not rounded')
    expect(screen.getByLabelText('p3 chamfer')).toBeDisabled()
    expect(screen.getByLabelText('p2 fillet')).toBeEnabled()
  })

  it('Repeat makes copies of the shape and selects them; the repeat has its number and step, and links to the shape', () => {
    render(<Harness initial={rect()} selection={pick(['s1'])} />)
    fireEvent.click(button('Repeat'))
    const r = current.defn.shapes[1]
    expect(r).toMatchObject({ kind: 'repeat', of: 's1', count: '3', dx: '160', dy: '0' }) // a step that clears the shape
    expect([...current.selection.shapes]).toEqual([r.id])
    expect(screen.queryByRole('button', { name: 'Repeat' })).toBeNull() // not a repeat of a repeat
    expect(screen.getByLabelText('Repeat count')).toHaveValue('3')
    commitText('Repeat count', 'n')
    expect(shapeOf(r.id).count).toBe('n')
    typeText('Repeat step x', '100')
    expect(drafts.at(-1).shapes[1].dx).toBe('100')
    commitText('Repeat step y', '5')
    expect(shapeOf(r.id).dy).toBe('5')
    fireEvent.click(button('shape1'))
    expect([...current.selection.shapes]).toEqual(['s1'])
  })
})

describe('Shape tab: the corner table', () => {
  it('a coordinate a constraint drives is read-only and shows where it is; a free one is typed', () => {
    render(<Harness initial={rect()} selection={pick(['s1'])} />)
    const p2y = screen.getByLabelText('p2 y') // the bottom side is level: p2 y follows p1
    expect(p2y).toBeDisabled()
    expect(p2y).toHaveValue('-20')
    expect(p2y).toHaveAttribute('title', 'Driven by horizontal k1: the value shown is the current one')
    typeText('p1 x', '-50')
    expect(drafts.at(-1).shapes[0].points[0].x).toBe('-50')
    fireEvent.blur(screen.getByLabelText('p1 x'))
    expect(shapeOf('s1').points[0].x).toBe('-50')
    commitText('p3 fillet', '4')
    expect(shapeOf('s1').points[2].fillet).toBe('4')
    typeText('p4 chamfer', '2')
    expect(drafts.at(-1).shapes[0].points[3].chamfer).toBe('2')
  })

  it('a fixed corner is marked; clicking a corner selects it, Shift-click adds it', () => {
    let d = rect()
    d = ops.addConstraint(d, evOf(d), { type: 'fixed', a: 'p1' }).defn
    render(<Harness initial={d} selection={pick(['s1'])} />)
    expect(screen.getAllByLabelText('fixed')).toHaveLength(1)
    fireEvent.click(button('p2'))
    expect([...current.selection.points]).toEqual(['p2'])
    fireEvent.click(button('p4'), { shiftKey: true })
    expect([...current.selection.points]).toEqual(['p2', 'p4'])
    fireEvent.click(button('p3'))
    expect([...current.selection.points]).toEqual(['p3'])
    expect(screen.getByLabelText('p3 x').closest('tr')).toHaveClass('selected')
  })

  it('fillet / chamfer the selected corners with the size typed, every corner, or make the rounded ones sharp again', () => {
    render(<Harness initial={rect()} selection={pick(['s1'])} />)
    expect(button('Fillet selected')).toBeDisabled()
    expect(button('Remove fillet / chamfer')).toBeDisabled()
    expect(button('Remove fillet / chamfer')).toHaveAttribute('title', 'Select a rounded or cut corner')
    commitText('Corner size', '6')
    fireEvent.click(button('All corners'))
    expect(shapeOf('s1').points.map((p) => p.fillet)).toEqual(['6', '6', '6', '6'])
    fireEvent.click(button('p1'))
    fireEvent.click(button('p3'), { shiftKey: true })
    commitText('Corner size', '3')
    fireEvent.click(button('Chamfer selected'))
    expect(shapeOf('s1').points.map((p) => [p.fillet, p.chamfer])).toEqual([['0', '3'], ['6', '0'], ['0', '3'], ['6', '0']])
    const sharp = button('Remove fillet / chamfer (2)')
    expect(sharp).toHaveAttribute('title', 'Make p1, p3 sharp again: no fillet or chamfer')
    fireEvent.click(sharp)
    expect(shapeOf('s1').points.map((p) => [p.fillet, p.chamfer])).toEqual([['0', '0'], ['6', '0'], ['0', '0'], ['6', '0']])
  })
})

describe('Shape tab: attachments', () => {
  const twoRects = () => rect(rect(), [60, -10, 80, 10])

  it('Make attachment asks for a name: canceled does nothing, a bad or taken name is refused, a good one selects the attachment', () => {
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue(null)
    render(<Harness initial={twoRects()} selection={pick(['s2'])} />)
    fireEvent.click(button('Make attachment'))
    expect(prompt).toHaveBeenCalledWith('Name of the attachment (its option is <name>_sides: the sides that have it)', 'claw')
    expect(commits).toHaveLength(0)
    prompt.mockReturnValue('1claw')
    fireEvent.click(button('Make attachment'))
    expect(notify).toHaveBeenLastCalledWith('A name uses letters, digits and underscores, starting with a letter')
    prompt.mockReturnValue('shape1')
    fireEvent.click(button('Make attachment'))
    expect(notify).toHaveBeenLastCalledWith('There is already a shape named shape1')
    prompt.mockReturnValue(' claw ')
    fireEvent.click(button('Make attachment'))
    expect(shapeOf('s3')).toMatchObject({ kind: 'attach', name: 'claw', of: ['s2'], option: 'claw_sides' })
    expect([...current.selection.shapes]).toEqual(['s3'])
    expect(screen.getByRole('group', { name: 'Attachment' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Shape layer')).toBeNull() // an attachment is on its shapes' layer
  })

  const withClaw = () => {
    let d = twoRects()
    d = ops.addPin(d, { name: 'tip', x: 80, y: 0 }).defn
    d = ops.addPin(d, { name: 'base', x: -40, y: 0 }).defn
    d = ops.addParam(d, 'claw_w', 20).defn
    d = ops.addParam(d, 'reach', 60).defn
    d = ops.setPointField(d, 'p6', 'x', 'reach + claw_w')
    d = ops.setPointField(d, 'p2', 'x', 'reach - 20') // reach is used by the rest of the drawing too
    const a = ops.addAttach(d, ['s2'], evOf(d), 'claw')
    return a.defn
  }

  it('its option is renamed (a bad name refused); its parts link to them', () => {
    render(<Harness initial={withClaw()} selection={pick(['s3'])} />)
    const group = within(screen.getByRole('group', { name: 'Attachment' }))
    expect(group.getByText(/By default/)).toHaveTextContent("By default claw_sides = 'east'")
    commitText('Attachment option', 'reach')
    expect(notify).toHaveBeenLastCalledWith('reach is the name of a parameter or another option')
    commitText('Attachment option', 'arms')
    expect(shapeOf('s3').option).toBe('arms')
    fireEvent.click(group.getByRole('button', { name: 'shape2' }))
    expect([...current.selection.shapes]).toEqual(['s2'])
    expect(screen.getByText(/Part of the attachment/)).toHaveTextContent('Part of the attachment claw: edit it here, and its copies on the other sides follow.')
    expect(screen.queryByRole('button', { name: 'Make attachment' })).toBeNull()
    fireEvent.click(button('claw'))
    expect([...current.selection.shapes]).toEqual(['s3'])
  })

  it('a pin ticked goes with it and is named after each side', () => {
    render(<Harness initial={ops.addSite(withClaw(), 's3')} selection={pick(['s3'])} />)
    const tip = screen.getByLabelText('Pin tip goes with the attachment')
    expect(tip).toBeChecked() // it sat on the claw when the attachment was made
    expect(tip.parentElement).toHaveTextContent('east, north')
    const basePin = screen.getByLabelText('Pin base goes with the attachment')
    expect(basePin).not.toBeChecked()
    expect(basePin.nextElementSibling).toHaveAttribute('title', 'Tick to copy pin base to each side: base_east, base_north')
    fireEvent.click(basePin)
    expect(shapeOf('s3').pins).toEqual(['tip', 'base'])
    expect(screen.getByLabelText('Pin base goes with the attachment').parentElement).toHaveTextContent('base_east, base_north')
  })

  it('sides: added one quarter turn on, or the other three; renamed, turned, flipped and removed', () => {
    render(<Harness initial={withClaw()} selection={pick(['s3'])} />)
    fireEvent.click(button('Side'))
    expect(shapeOf('s3').sites.map((s) => [s.name, s.angle])).toEqual([['east', undefined], ['north', '90']])
    fireEvent.click(button('The other quarter turns'))
    expect(shapeOf('s3').sites.map((s) => s.name)).toEqual(['east', 'north', 'west', 'south'])
    expect(screen.getByText('as drawn')).toBeInTheDocument() // the first side has no turn of its own
    commitText('Side 2 name', 'up 1')
    expect(notify).toHaveBeenLastCalledWith('A side is named with letters, digits and underscores, starting with a letter')
    commitText('Side 2 name', 'top')
    expect(shapeOf('s3').sites[1].name).toBe('top')
    typeText('top Turn (°)', '45')
    expect(drafts.at(-1).shapes.find((s) => s.id === 's3').sites[1].angle).toBe('45')
    fireEvent.blur(screen.getByLabelText('top Turn (°)'))
    expect(shapeOf('s3').sites[1].angle).toBe('45')
    commitText('west Move x', '12')
    expect(shapeOf('s3').sites[2].dx).toBe('12')
    fireEvent.change(screen.getByLabelText('south flip'), { target: { value: 'x' } })
    expect(shapeOf('s3').sites[3].mirror).toBe('x')
    fireEvent.click(screen.getByLabelText('top on by default'))
    expect(shapeOf('s3').sites[1].on).toBe(true)
    expect(screen.queryByLabelText('Remove side east')).toBeNull() // the first side stays
    fireEvent.click(screen.getByLabelText('Remove side west'))
    expect(shapeOf('s3').sites.map((s) => s.name)).toEqual(['east', 'top', 'south'])
  })

  it('parameters only its drawing uses can be separate on each side; shared ones are behind a toggle', () => {
    render(<Harness initial={ops.addSite(withClaw(), 's3')} selection={pick(['s3'])} />)
    const own = within(screen.getByRole('group', { name: 'Separate on each side' }))
    expect(own.getByLabelText('claw_w separate on each side')).toBeChecked() // made so when the attachment was made
    expect(own.queryByLabelText('reach separate on each side')).toBeNull()
    expect(own.getByText('claw_w_east')).toBeInTheDocument() // the option name of a side
    fireEvent.click(own.getByRole('button', { name: '+ 1 shared with the rest' }))
    fireEvent.click(own.getByLabelText('reach separate on each side'))
    expect(shapeOf('s3').own).toEqual(['claw_w', 'reach'])
    expect(shapeOf('s3').sites[1].values).toEqual({ claw_w: 20, reach: 60 }) // the other side starts with the values now
    expect(screen.getByLabelText('reach on north')).toHaveValue('60')
    commitText('reach on north', 'far')
    expect(notify).toHaveBeenLastCalledWith('The value of reach on a side is a number')
    typeText('claw_w on north', '9')
    expect(drafts.at(-1).shapes.find((s) => s.id === 's3').sites[1].values.claw_w).toBe(9)
    fireEvent.blur(screen.getByLabelText('claw_w on north'))
    expect(shapeOf('s3').sites[1].values.claw_w).toBe(9)
    fireEvent.click(own.getByRole('button', { name: 'hide the shared ones' }))
    expect(own.getByLabelText('reach separate on each side')).toBeChecked() // ticked ones stay listed
    fireEvent.click(own.getByLabelText('claw_w separate on each side'))
    expect(shapeOf('s3').own).toEqual(['reach'])
  })

  it('without pins it says to add one; a side whose formula is broken is reported', () => {
    let d = twoRects()
    d = ops.addAttach(d, ['s2'], evOf(d), 'claw').defn
    d = ops.addSite(d, 's3')
    d = ops.setSite(d, 's3', 1, { angle: 'nope' }).defn
    render(<Harness initial={d} selection={pick(['s3'])} />)
    expect(screen.getByText(/no pins - add one on the drawing/)).toBeInTheDocument()
    expect(screen.getByText('A side has a formula with a problem (see the list above).')).toBeInTheDocument()
  })
})

describe('Shape tab: booleans', () => {
  // a 20 x 10 island cut out of an 80 x 40 pad
  const cut = () => {
    let d = rect()
    d = rect(d, [-10, -5, 10, 5])
    return ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
  }

  it('Unite on a metal pad and a gap inside it: the gap is cut out, a hollow strip of metal', () => {
    let d = rect()
    d = rect(d, [-10, -5, 10, 5])
    d = ops.setShape(d, 's2', { layer: 'gap' })
    render(<Harness initial={d} selection={pick(['s1', 's2'])} />)
    const combine = within(screen.getByRole('group', { name: 'Combine' }))
    expect(combine.getByRole('button', { name: 'Unite' })).toHaveAttribute('title', expect.stringMatching(/gaps cut out/))
    fireEvent.click(combine.getByRole('button', { name: 'Unite' }))
    expect(shapeOf('s3')).toMatchObject({ kind: 'boolean', op: 'subtract', a: ['s1'], b: ['s2'], layer: 'metal' })
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/gap is cut out of the metal/))
  })

  it('a shape inside a boolean sets the GDS layer of the boolean, the result that is written', () => {
    render(<Harness initial={cut()} selection={pick(['s1'])} />)
    expect(screen.getByText('GDS layer (of cut1)')).toBeInTheDocument()
    const gds = screen.getByLabelText('Shape GDS layer')
    fireEvent.focus(gds)
    fireEvent.change(gds, { target: { value: '20' } })
    fireEvent.blur(gds)
    expect(shapeOf('s3').gds).toBe('20/0')
    expect(shapeOf('s1').gds).toBeUndefined()
  })

  it('its operation, and which shapes are A and which B', () => {
    render(<Harness initial={cut()} selection={pick(['s3'])} />)
    const group = within(screen.getByRole('group', { name: 'Boolean' }))
    expect(group.getByLabelText('Boolean operation')).toHaveValue('subtract')
    expect([...group.getByLabelText('Boolean operation').options].map((o) => o.textContent)).toEqual(['Unite (A and B)', 'Cut B out of A', 'Overlap of A and B', 'Either, not both'])
    fireEvent.change(group.getByLabelText('Boolean operation'), { target: { value: 'xor' } })
    expect(shapeOf('s3').op).toBe('xor')
    expect(group.getByText(/On the metal layer, as its first A shape \(shape1\)/)).toBeInTheDocument()
    fireEvent.change(group.getByLabelText('shape2 side'), { target: { value: 'a' } })
    expect(shapeOf('s3')).toMatchObject({ a: ['s1', 's2'], b: [] })
    fireEvent.change(group.getByLabelText('shape1 side'), { target: { value: 'b' } })
    fireEvent.change(group.getByLabelText('shape2 side'), { target: { value: 'b' } })
    expect(notify).toHaveBeenLastCalledWith('A needs at least one shape')
    fireEvent.click(group.getByRole('button', { name: 'shape1' }))
    expect([...current.selection.shapes]).toEqual(['s1'])
  })

  it('Swap A and B; taking out the last A shape is refused, taking out a B shape draws it on its own again', () => {
    render(<Harness initial={cut()} selection={pick(['s3'])} />)
    fireEvent.click(button('Swap A and B'))
    expect(shapeOf('s3')).toMatchObject({ a: ['s2'], b: ['s1'] })
    fireEvent.click(button('Take shape2 out'))
    expect(notify).toHaveBeenLastCalledWith('A needs at least one shape: delete the boolean to take them all out')
    fireEvent.click(button('Take shape1 out'))
    expect(shapeOf('s3')).toMatchObject({ a: ['s2'], b: [] })
    fireEvent.click(button('Swap A and B'))
    expect(notify).toHaveBeenLastCalledWith('B is empty: there is nothing to swap A with')
  })

  it('a shape in a boolean says which side it is on, links to it and can be taken out', () => {
    render(<Harness initial={cut()} selection={pick(['s2'])} />)
    const note = screen.getByText(/of the boolean/)
    expect(note).toHaveTextContent('B of the boolean cut1: only the result is drawn. Take it out')
    expect(screen.queryByRole('button', { name: 'Make attachment' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Repeat' })).toBeNull()
    fireEvent.click(within(note).getByRole('button', { name: 'Take it out' }))
    expect(shapeOf('s3').b).toEqual([])
  })

  it('the only A shape cannot be taken out from its own panel', () => {
    render(<Harness initial={cut()} selection={pick(['s1'])} />)
    fireEvent.click(within(screen.getByText(/of the boolean/)).getByRole('button', { name: 'Take it out' }))
    expect(notify).toHaveBeenLastCalledWith('A needs at least one shape: delete the boolean to take them all out')
    fireEvent.click(within(screen.getByText(/of the boolean/)).getByRole('button', { name: 'cut1' }))
    expect([...current.selection.shapes]).toEqual(['s3'])
  })

  it('a selected corner of a combined shape rounds the result there; the boolean lists its rounded corners', () => {
    const { unmount } = render(<Harness initial={cut()} selection={pick(['s2'], ['p5'])} />)
    const corners = within(screen.getByRole('group', { name: 'Corners of the combined shape' }))
    expect(corners.getByRole('heading')).toHaveTextContent('Corners of cut1')
    commitText('Combined corner radius', '3')
    fireEvent.click(corners.getByRole('button', { name: 'Round cut1 here' }))
    expect(shapeOf('s3').rounds).toEqual([{ at: 'p5', r: '3' }])
    const after = current.defn
    unmount()
    render(<Harness initial={after} selection={pick(['s3'])} />)
    const table = within(screen.getByRole('table', { name: 'Rounded corners' }))
    commitText('Radius at p5', ' ')
    expect(shapeOf('s3').rounds).toEqual([{ at: 'p5', r: '0' }]) // blank: 0
    commitText('Radius at p5', 'r_in')
    expect(shapeOf('s3').rounds).toEqual([{ at: 'p5', r: 'r_in' }])
    fireEvent.click(table.getByRole('button', { name: 'Sharp at p5' }))
    expect(shapeOf('s3').rounds).toEqual([])
    expect(screen.queryByRole('table', { name: 'Rounded corners' })).toBeNull()
  })

  it('a union of polygons can become one shape; a union of shapes that do not touch cannot', () => {
    let d = rect()
    d = rect(d, [20, -10, 60, 10])
    d = ops.addBoolean(d, ['s1', 's2'], [], 'union').defn
    const { unmount } = render(<Harness initial={d} selection={pick(['s3'])} />)
    fireEvent.click(button('Make one shape'))
    const merged = current.defn.shapes.find((s) => s.id === [...current.selection.shapes][0])
    expect(merged).toMatchObject({ kind: 'polygon', name: 'union1' })
    expect(merged.points).toHaveLength(8)
    unmount()
    let apart = rect()
    apart = rect(apart, [60, -10, 80, 10])
    apart = ops.addBoolean(apart, ['s1', 's2'], [], 'union').defn
    render(<Harness initial={apart} selection={pick(['s3'])} />)
    fireEvent.click(button('Make one shape'))
    expect(notify).toHaveBeenLastCalledWith('These shapes do not touch or overlap, so they would stay separate pieces')
    expect(commits).toHaveLength(1)
  })

  it('a cut cannot be made one shape', () => {
    render(<Harness initial={cut()} selection={pick(['s3'])} />)
    expect(screen.queryByRole('button', { name: 'Make one shape' })).toBeNull()
  })
})

describe('Shape tab: several shapes', () => {
  const twoRects = () => rect(rect(), [60, -10, 80, 10])

  it('lists them; clicking one selects it alone; Make attachment makes one of them all', () => {
    vi.spyOn(window, 'prompt').mockReturnValue('pair')
    render(<Harness initial={twoRects()} selection={pick(['s1', 's2'])} />)
    const panel = within(screen.getByRole('region', { name: 'Selected shapes' }))
    expect(panel.getByRole('heading', { name: '2 shapes' })).toBeInTheDocument()
    expect(panel.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['shape1 polygon, metal', 'shape2 polygon, metal'])
    fireEvent.click(panel.getByRole('button', { name: 'Make attachment' }))
    expect(shapeOf('s3')).toMatchObject({ kind: 'attach', name: 'pair', of: ['s1', 's2'] })
    expect([...current.selection.shapes]).toEqual(['s3'])
  })

  it('a list item selects that shape alone', () => {
    render(<Harness initial={twoRects()} selection={pick(['s1', 's2'])} />)
    fireEvent.click(within(screen.getByRole('region', { name: 'Selected shapes' })).getByRole('button', { name: 'shape2' }))
    expect([...current.selection.shapes]).toEqual(['s2'])
  })

  it('corners of several shapes are filleted or chamfered together, and made sharp again', () => {
    render(<Harness initial={twoRects()} selection={pick(['s1', 's2'], ['p1', 'p5'])} />)
    const group = within(screen.getByRole('group', { name: 'Selected corners' }))
    expect(group.getByRole('heading')).toHaveTextContent('Corners p1, p5')
    expect(group.getByRole('button', { name: 'Remove fillet / chamfer' })).toBeDisabled()
    commitText('Corner size', '4')
    fireEvent.click(group.getByRole('button', { name: 'Fillet selected' }))
    expect([shapeOf('s1').points[0].fillet, shapeOf('s2').points[0].fillet]).toEqual(['4', '4'])
    fireEvent.click(group.getByRole('button', { name: 'Chamfer selected' }))
    expect([shapeOf('s1').points[0], shapeOf('s2').points[0]].map((p) => [p.fillet, p.chamfer])).toEqual([['0', '4'], ['0', '4']])
    fireEvent.click(group.getByRole('button', { name: 'Remove fillet / chamfer (2)' }))
    expect([shapeOf('s1').points[0], shapeOf('s2').points[0]].map((p) => [p.fillet, p.chamfer])).toEqual([['0', '0'], ['0', '0']])
  })

  it('Combine: A is the biggest to start with; A − B, B − A, Overlap and Either-not-both each make a boolean and select it', () => {
    const cases = [
      ['A − B', 'subtract', ['s1'], ['s2']],
      ['B − A', 'subtract', ['s2'], ['s1']],
      ['Overlap', 'intersect', ['s1'], ['s2']],
      ['Either, not both', 'xor', ['s1'], ['s2']],
    ]
    for (const [label, op, a, b] of cases) {
      const { unmount } = render(<Harness initial={twoRects()} selection={pick(['s2', 's1'])} />)
      const group = within(screen.getByRole('group', { name: 'Combine' }))
      expect(group.getByLabelText('Shape A')).toHaveValue('s1')
      expect(group.getByText('B: shape2')).toBeInTheDocument()
      fireEvent.click(group.getByRole('button', { name: label }))
      expect(shapeOf('s3')).toMatchObject({ kind: 'boolean', op, a, b })
      expect([...current.selection.shapes]).toEqual(['s3'])
      unmount()
    }
  })

  it('choosing another A changes which shape is kept', () => {
    render(<Harness initial={twoRects()} selection={pick(['s1', 's2'])} />)
    const group = within(screen.getByRole('group', { name: 'Combine' }))
    fireEvent.change(group.getByLabelText('Shape A'), { target: { value: 's2' } })
    expect(group.getByText('B: shape1')).toBeInTheDocument()
    fireEvent.click(group.getByRole('button', { name: 'A − B' }))
    expect(shapeOf('s3')).toMatchObject({ op: 'subtract', a: ['s2'], b: ['s1'] })
  })

  it('Unite of shapes that do not touch keeps them, united as a boolean, and says why', () => {
    render(<Harness initial={twoRects()} selection={pick(['s1', 's2'])} />)
    fireEvent.click(within(screen.getByRole('group', { name: 'Combine' })).getByRole('button', { name: 'Unite' }))
    expect(notify).toHaveBeenCalledWith('Kept as separate shapes, united: These shapes do not touch or overlap, so they would stay separate pieces')
    expect(shapeOf('s3')).toMatchObject({ kind: 'boolean', op: 'union', a: ['s1', 's2'], b: [] })
  })

  it('a boolean can itself be combined with another shape (booleans nest)', () => {
    let d = twoRects()
    d = ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
    d = rect(d, [100, 0, 120, 10]) // s4
    render(<Harness initial={d} selection={pick(['s3', 's4'])} />)
    const group = within(screen.getByRole('group', { name: 'Combine' }))
    fireEvent.click(group.getByRole('button', { name: 'Overlap' }))
    expect(shapeOf('s5')).toMatchObject({ kind: 'boolean', op: 'intersect', a: ['s3'], b: ['s4'] })
  })

  it('no Combine when one of them is an attachment', () => {
    let d = twoRects()
    d = rect(d, [100, 0, 120, 10])
    d = ops.addAttach(d, ['s3'], evOf(d), 'claw').defn
    render(<Harness initial={d} selection={pick(['s1', 's4'])} />)
    expect(screen.queryByRole('group', { name: 'Combine' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Make attachment' })).toBeNull()
  })

  it('two circles offer Connect; two already joined link to the connection; a circle and another shape say why not', () => {
    const onConnect = vi.fn()
    let d = ops.addCircle(base(), 0, 0, 10).defn
    d = ops.addCircle(d, 60, 0, 10).defn
    const { unmount } = render(<Harness initial={d} selection={pick(['s1', 's2'])} onConnect={onConnect} />)
    fireEvent.click(button('Connect'))
    expect(onConnect).toHaveBeenCalled()
    unmount()
    const joined = ops.addBridge(d, 's1', 's2', evOf(d)).defn
    const second = render(<Harness initial={joined} selection={pick(['s1', 's2'])} />)
    expect(screen.getByText(/Already joined by connection1/)).toBeInTheDocument()
    fireEvent.click(button('edit it'))
    expect([...current.selection.shapes]).toEqual(['s3'])
    second.unmount()
    const mixed = rect(ops.addCircle(base(), 0, 0, 10).defn, [40, 0, 60, 10])
    render(<Harness initial={mixed} selection={pick(['s1', 's2'])} />)
    expect(screen.getByText('Only two circles can be connected')).toBeInTheDocument()
  })

  it('sizes in common: one parameter for the radius of every circle picked, made from the value', () => {
    vi.spyOn(window, 'prompt').mockReturnValue('r_all')
    let d = ops.addCircle(base(), 0, 0, 10).defn
    d = ops.addCircle(d, 60, 0, 10).defn
    render(<Harness initial={d} selection={pick(['s1', 's2'])} />)
    const group = within(screen.getByRole('group', { name: 'Sizes in common' }))
    fireEvent.change(group.getByLabelText('Parameter for Radius of circle1, circle2'), { target: { value: '\u0000new' } })
    expect(current.defn.params).toEqual([expect.objectContaining({ name: 'r_all', value: 10 })])
    expect(current.defn.shapes.map((s) => s.r)).toEqual(['r_all', 'r_all'])
  })
})

describe('Shape tab: Center on origin', () => {
  it('moves one shape, or several together, so the middle of what they cover is at the origin', () => {
    const d0 = rect(base(), [10, 0, 50, 20]) // middle at (30, 10)
    const sid = d0.shapes[0].id
    render(<Harness initial={d0} selection={pick([sid])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Center on origin' }))
    const box = boxOfShapes(evOf(current.defn), new Set([sid]))
    expect(box).toEqual([-20, -10, 20, 10])
    expect(screen.getByRole('button', { name: 'Center on origin' })).toBeDisabled() // already there
  })

  it('two shapes keep their places relative to each other', () => {
    const d1 = rect(rect(base(), [0, 0, 10, 10]), [20, 0, 30, 10]) // together [0, 0, 30, 10]
    const ids = d1.shapes.map((s) => s.id)
    render(<Harness initial={d1} selection={pick(ids)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Center on origin' }))
    const ev = evOf(current.defn)
    expect(boxOfShapes(ev, new Set(ids))).toEqual([-15, -5, 15, 5])
    expect(boxOfShapes(ev, new Set([ids[0]]))).toEqual([-15, -5, -5, 5])
  })
})

describe('sizes of a centered shape keep their middle', () => {
  const grow = (defn, name, value) => ({ ...defn, params: defn.params.map((p) => (p.name === name ? { ...p, value } : p)) })

  it('a size made a parameter while the shape is centered on the origin grows both ways', () => {
    const d0 = rect(base(), [-70, -5, 70, 5])
    const sid = d0.shapes[0].id
    vi.spyOn(window, 'prompt').mockReturnValue('arm_length')
    render(<Harness initial={d0} selection={pick([sid])} />)
    fireEvent.change(screen.getByLabelText('Parameter for shape1 width'), { target: { value: '\u0000new' } })
    expect(boxOfShapes(evOf(grow(current.defn, 'arm_length', 400)), new Set([sid]))).toEqual([-200, -5, 200, 5])
  })

  it('one off the origin keeps an end; Center on origin then makes it grow both ways', () => {
    const d0 = rect(base(), [0, 0, 40, 10])
    const sid = d0.shapes[0].id
    vi.spyOn(window, 'prompt').mockReturnValue('w')
    render(<Harness initial={d0} selection={pick([sid])} />)
    fireEvent.change(screen.getByLabelText('Parameter for shape1 width'), { target: { value: '\u0000new' } })
    const one = boxOfShapes(evOf(grow(current.defn, 'w', 100)), new Set([sid]))
    expect(one[2] - one[0]).toBe(100)
    expect(one[0] === 0 || one[2] === 40).toBe(true) // an end stayed
    fireEvent.click(screen.getByRole('button', { name: 'Center on origin' }))
    expect(boxOfShapes(evOf(grow(current.defn, 'w', 100)), new Set([sid]))).toEqual([-50, -5, 50, 5])
  })
})
