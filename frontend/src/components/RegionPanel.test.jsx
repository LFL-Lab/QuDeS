// RegionPanel: "Simulation region" - simulate only part of the chip, either
// the selected objects (with ground in their bounding box) or a piece cut out
// by horizontal / vertical cut lines, plus extra ground per side. It is
// controlled: the Design page owns the state and sends POST /design/region on
// Apply (see Design.flows.test.jsx for the full round trip).
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import RegionPanel from './RegionPanel.jsx'

const NO_EXTEND = { left: 0, right: 0, top: 0, bottom: 0 }

function renderPanel(props = {}) {
  const handlers = {
    setMethod: vi.fn(), onRemoveCut: vi.fn(), onClearCuts: vi.fn(), setPickPiece: vi.fn(), setExtend: vi.fn(),
    setView: vi.fn(), onApply: vi.fn(), onReset: vi.fn(), onUseCutTool: vi.fn(),
  }
  const all = {
    units: 'mm', region: null, method: 'objects', selectedComps: [], cuts: { x: [], y: [] }, pickPiece: false,
    pieceRect: null, extend: NO_EXTEND, view: 'region', busy: false, error: null, ...handlers, ...props,
  }
  const utils = render(<RegionPanel {...all} />)
  return { ...utils, ...handlers, rerender: (p) => utils.rerender(<RegionPanel {...all} {...p} />) }
}

const apply = () => screen.getByRole('button', { name: /Apply region/ })

describe('RegionPanel', () => {
  it('no region: "Simulating the full chip", no Region / Full chip view switch, no reset', () => {
    renderPanel()
    expect(screen.getByText('Simulating the full chip.')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Show' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Full chip/ })).toBeNull()
  })

  it('Selected objects: Apply needs at least one selected object; the selection is listed', () => {
    const p = renderPanel()
    expect(screen.getByText('No objects selected.')).toBeInTheDocument()
    expect(apply()).toBeDisabled()
    p.rerender({ selectedComps: ['Q1', 'TL'] })
    expect(screen.getByText('Q1')).toHaveClass('region-chip')
    fireEvent.click(apply())
    expect(p.onApply).toHaveBeenCalled()
  })

  it('the method tabs switch between Selected objects and Cut lines', () => {
    const p = renderPanel()
    expect(screen.getByRole('tab', { name: /Selected objects/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: /Cut lines/ }))
    expect(p.setMethod).toHaveBeenCalledWith('cut')
  })

  it('Cut lines: "Draw cut lines" picks the cut tool; "Pick piece" is disabled until there is a cut', () => {
    const p = renderPanel({ method: 'cut' })
    fireEvent.click(screen.getByRole('button', { name: /Draw cut lines/ }))
    expect(p.onUseCutTool).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Pick piece to keep/ })).toBeDisabled()
    expect(apply()).toBeDisabled()
  })

  it('Cut lines: lists each cut (µm), removes one or all, and toggles pick-piece', () => {
    const p = renderPanel({ method: 'cut', cuts: { x: [0.5], y: [0.25] } })
    expect(screen.getByText(/Vertical at x = 500 µm/)).toBeInTheDocument()
    expect(screen.getByText(/Horizontal at y = 250 µm/)).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove cut' })[1])
    expect(p.onRemoveCut).toHaveBeenCalledWith('y', 0)
    fireEvent.click(screen.getByRole('button', { name: 'clear all cuts' }))
    expect(p.onClearCuts).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Pick piece to keep/ }))
    expect(p.setPickPiece).toHaveBeenCalledWith(true)
    p.rerender({ pickPiece: true })
    fireEvent.click(screen.getByRole('button', { name: /Click a piece/ }))
    expect(p.setPickPiece).toHaveBeenLastCalledWith(false)
  })

  it('Cut lines: once a piece is picked its size shows and Apply is enabled', () => {
    renderPanel({ method: 'cut', cuts: { x: [0.5], y: [] }, pieceRect: [0.5, 0, 1, 1] })
    expect(screen.getByText('Keeping a piece of 500 µm × 1 mm.')).toBeInTheDocument()
    expect(apply()).toBeEnabled()
  })

  it('extra ground per side edits one side at a time; with cuts it warns that the cut end touches ground', () => {
    const p = renderPanel({ method: 'cut', extend: { ...NO_EXTEND, left: 50 } })
    expect(screen.getByText(/Metal cut at an extended side touches the added ground/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Extra ground right (µm)'), { target: { value: '20' } })
    expect(p.setExtend).toHaveBeenCalledWith({ left: 50, right: '20', top: 0, bottom: 0 })
  })

  it('an applied objects region: summary with size and components, view switch and Full chip reset', () => {
    const region = { method: 'objects', components: ['Q1', 'TL'], outer: [0, 0, 0.5, 0.25], inner: [0, 0, 0.5, 0.25], extend: NO_EXTEND }
    const p = renderPanel({ region, selectedComps: ['Q1', 'TL'] })
    expect(screen.getByText(/Simulating/)).toHaveTextContent('Simulating 2 objects, 500 µm × 250 µm (Q1, TL)')
    // Two "Full chip" buttons: the view switch (show the whole chip) and the reset (simulate it all again).
    const [viewFull, reset] = screen.getAllByRole('button', { name: /Full chip/ })
    expect(screen.getByRole('button', { name: 'Region' })).toHaveClass('on')
    fireEvent.click(viewFull)
    expect(p.setView).toHaveBeenCalledWith('full')
    expect(p.onReset).not.toHaveBeenCalled()
    fireEvent.click(reset)
    expect(p.onReset).toHaveBeenCalled()
  })

  it('an applied cut region says "a cut-out piece"', () => {
    const region = { method: 'cut', components: [], outer: [0.5, 0, 1, 1], inner: [0.5, 0, 1, 1], cuts: { x: [0.5], y: [] }, extend: NO_EXTEND }
    renderPanel({ region, method: 'cut', cuts: region.cuts, pieceRect: region.inner })
    expect(screen.getByText(/Simulating/)).toHaveTextContent('Simulating a cut-out piece, 500 µm × 1 mm')
  })

  it('a cut of an objects region: the box chooses the region or the whole chip; the applied piece says what it was cut from', () => {
    const objects = { method: 'objects', components: ['Q1', 'LP1'], extend: { ...NO_EXTEND, top: 500 } }
    const setCutIn = vi.fn()
    const { rerender } = renderPanel({ method: 'cut', cutRegion: objects, cutIn: objects, setCutIn })
    const box = screen.getByRole('checkbox', { name: /Cut inside the region of Q1, LP1, not the whole chip/ })
    expect(box).toBeChecked()
    expect(screen.getByText(/only its objects and its ground/)).toBeInTheDocument()
    fireEvent.click(box)
    expect(setCutIn).toHaveBeenCalledWith(false)
    rerender({ cutIn: null })
    expect(screen.getByRole('checkbox', { name: /Cut inside the region/ })).not.toBeChecked()
    const region = { method: 'cut', outer: [0.5, 0, 1, 1], inner: [0.5, 0, 1, 1], cuts: { x: [0.5], y: [] }, extend: NO_EXTEND, within: objects }
    rerender({ region })
    expect(screen.getByText(/Simulating/)).toHaveTextContent('Simulating a piece cut from 2 objects, 500 µm × 1 mm')
  })

  it('no objects region applied: no such box', () => {
    renderPanel({ method: 'cut' })
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('busy disables Apply; errors are shown', () => {
    renderPanel({ selectedComps: ['Q1'], busy: true, error: 'Region is empty' })
    expect(apply()).toBeDisabled()
    expect(screen.getByText('Region is empty')).toBeInTheDocument()
  })
})

describe('RegionPanel: small controls', () => {
  it('the view switch reports Region / Full chip, and the objects tab reports the method', () => {
    const region = { method: 'objects', components: ['Q1'], outer: [0, 0, 0.5, 0.25], inner: [0, 0, 0.5, 0.25], extend: NO_EXTEND }
    const p = renderPanel({ region, method: 'cut', view: 'full', selectedComps: ['Q1'] })
    expect(screen.getByText(/Simulating/)).toHaveTextContent('Simulating 1 object, ')
    fireEvent.click(screen.getByRole('button', { name: 'Region' }))
    expect(p.setView).toHaveBeenCalledWith('region')
    fireEvent.click(screen.getByRole('tab', { name: /Selected objects/ }))
    expect(p.setMethod).toHaveBeenCalledWith('objects')
  })

  it('an applied region without a rectangle shows no size (does not crash)', () => {
    renderPanel({ region: { method: 'cut', components: [], outer: null, extend: NO_EXTEND } })
    expect(screen.getByText(/Simulating/)).toHaveTextContent('Simulating a cut-out piece,')
  })

  it('a chip stack: the whole stack, and the bumps / hardstops in the region kept or not', () => {
    const setFixtures = vi.fn()
    const fixtures = { bumps: true, hardstops: false }
    renderPanel({ stack: { bumps: 2, hardstops: 1 }, fixtures, setFixtures })
    expect(screen.getByText('Simulating the whole stack.')).toBeInTheDocument()
    expect(screen.getByText(/on every chip's ground plane/)).toBeInTheDocument()
    const bumps = screen.getByRole('checkbox', { name: /Include the bumps/ })
    const stops = screen.getByRole('checkbox', { name: /Include the hardstops/ })
    expect(bumps).toBeChecked()
    expect(stops).not.toBeChecked()
    fireEvent.click(stops)
    expect(setFixtures).toHaveBeenCalledWith({ bumps: true, hardstops: true })
  })

  it('a chip stack without hardstops: that box is disabled; a single chip has no such box', () => {
    renderPanel({ stack: { bumps: 2, hardstops: 0 }, fixtures: { bumps: true, hardstops: false }, setFixtures: vi.fn() })
    expect(screen.getByRole('checkbox', { name: /Include the hardstops/ })).toBeDisabled()
    renderPanel()
    expect(screen.getAllByRole('checkbox', { name: /Include the bumps/ })).toHaveLength(1)
  })
})
