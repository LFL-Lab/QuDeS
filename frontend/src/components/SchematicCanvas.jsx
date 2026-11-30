import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import SchematicSymbol from './SchematicSymbols.jsx'
import { placeLabels } from '../utils/schematicLabels.js'
import {
  GRID,
  localBounds,
  symbolTransform,
  terminalPoint,
  valueLabel,
  worldBounds,
  worldTerminals,
} from '../utils/schematicSymbols.js'
import {
  addNode,
  addWire,
  connectedTerminals,
  defaultParams,
  docBounds,
  dragComponents,
  copyComponents,
  duplicateComponents,
  fitView,
  mirrorComponents,
  pasteComponents,
  removeItems,
  rotateComponents,
  sameTerminal,
  snap,
  termKey,
  toggleRoute,
  wireEnds,
  wirePoints,
} from '../utils/schematicDoc.js'
import './SchematicCanvas.css'

// Pixels a press may move before it becomes a drag.
const MOVE_SLOP = 3
// Component types drawn without an id and value label.
const NO_LABEL = ['node', 'ground', 'open']
const EMPTY = { components: [], wires: [] }
// The zoom range (scale factor) and how fast the wheel zooms (per pixel of wheel delta).
const MIN_ZOOM = 0.2
const MAX_ZOOM = 4
const WHEEL_ZOOM_RATE = 0.0015

const HINT_PLACING = 'Click to place · R rotate · F mirror · Esc or right-click to stop'
const HINT_WIRING = 'Click another terminal to finish the wire · click blank sheet to end it in a junction · Esc to cancel'
const HINT_IDLE =
  'Drag from a terminal to wire (drop on blank sheet for a junction) · drag parts to move · R rotate · F mirror · Del delete · wheel zoom · right-drag pan'

// Whether a key event is typing into a form field, which the sheet's shortcuts must leave alone.
function typed(e) {
  const t = e.target
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

// A polyline's points attribute: "x,y x,y ...".
const pointsAttr = (points) => points.map((u) => `${u.x},${u.y}`).join(' ')

// The terminal { component, terminal } under element `el`, read from its data-terminal="component:terminal".
function terminalOf(el) {
  const node = el?.closest?.('[data-terminal]')
  if (!node) return null
  const value = node.getAttribute('data-terminal')
  const at = value.lastIndexOf(':')
  return { component: value.slice(0, at), terminal: value.slice(at + 1) }
}

// The same terminal object when `next` names the hovered one, so the hover state does not change for nothing.
function sameHover(current, next) {
  if (current === next) return current
  if (current && next && current.component === next.component && current.terminal === next.terminal) return current
  return next
}

// `list` with `id` added, or removed when it is already there.
function toggledIn(list, id) {
  if (list.includes(id)) return list.filter((item) => item !== id)
  return [...list, id]
}

// The hint under the sheet for what a click does now.
function hintFor(placing, wireFrom) {
  if (placing) return HINT_PLACING
  if (wireFrom) return HINT_WIRING
  return HINT_IDLE
}

/**
 * The schematic sheet: draw components, wire terminals, and move, rotate or delete them.
 *
 * The document belongs to the parent. Drags call onChange(next, { transient: true }) as they go and onCommit() at the
 * end, so a whole drag is one undo step. To wire, press on a terminal and drag onto another, or click one terminal and
 * then another.
 *
 * @param {object} props
 * @param {{components: object[], wires: object[]}} props.doc The schematic document.
 * @param {Object<string, object>} props.defs The component definitions by type.
 * @param {{components: string[], wires: string[]}} [props.selection] The selected component and wire ids.
 * @param {(selection: object) => void} props.onSelect Replaces the selection.
 * @param {(doc: object, options?: {transient: boolean}) => void} props.onChange Replaces the document.
 * @param {() => void} [props.onCommit] Ends a drag as one undo step.
 * @param {{type: string, params?: object}|null} [props.placing=null] The palette component being placed.
 * @param {(x: number, y: number, orient: object) => void} [props.onPlace] Places it at a snapped sheet point.
 * @param {() => void} [props.onCancelPlace] Stops placing.
 * @param {string|null} [props.errorComponent=null] The id of a component to mark as in error.
 * @param {number} [props.fitKey=0] Change it to fit the view to the document, as after opening a file or New.
 * @param {boolean} [props.active=true] False while the page is switched away; keys are then ignored.
 */
export default function SchematicCanvas({
  doc,
  defs,
  selection = EMPTY,
  onSelect,
  onChange,
  onCommit,
  placing = null,
  onPlace,
  onCancelPlace,
  errorComponent = null,
  fitKey = 0,
  active = true,
}) {
  const svg = useRef(null)
  const [view, setView] = useState({ x: 40, y: 40, k: 1 })
  // The pointer in sheet coordinates.
  const [cursor, setCursor] = useState(null)
  const [wireFrom, setWireFrom] = useState(null)
  const [box, setBox] = useState(null)
  // The rotation and mirroring of the component being placed.
  const [orient, setOrient] = useState({ rotation: 0, mirror: false })
  const [hoverTerm, setHoverTerm] = useState(null)
  // What Ctrl+C took: { components, wires, pastes }.
  const clipboard = useRef(null)
  const drag = useRef(null)
  const live = useRef({})
  live.current = { doc, view, selection, onChange, onCommit, onSelect, onCancelPlace, placing, defs, wireFrom, orient, active }

  const comps = useMemo(() => new Map(doc.components.map((c) => [c.id, c])), [doc.components])
  const connected = useMemo(() => connectedTerminals(doc), [doc])
  const labels = useMemo(() => {
    const shown = doc.components
      .filter((c) => !NO_LABEL.includes(c.type))
      .map((c) => {
        const value = valueLabel(c, defs[c.type])
        return { id: c.id, value, text: value ? `${c.id} ${value}` : c.id }
      })
    return { shown, at: placeLabels(doc, shown) }
  }, [doc, defs])
  const selected = useMemo(() => new Set(selection.components), [selection.components])
  const selectedWires = useMemo(() => new Set(selection.wires), [selection.wires])

  const sheet = useCallback((e) => {
    const r = svg.current.getBoundingClientRect()
    const { view: v } = live.current
    return { x: (e.clientX - r.left - v.x) / v.k, y: (e.clientY - r.top - v.y) / v.k }
  }, [])

  // View.
  const fit = useCallback(() => {
    const r = svg.current?.getBoundingClientRect()
    setView(fitView(docBounds(live.current.doc), r?.width || 0, r?.height || 0))
  }, [])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only when asked: on mount and when fitKey changes
  useEffect(fit, [fitKey])

  // Zooms by `factor`, keeping the screen point (px, py) fixed.
  function zoomAt(factor, px, py) {
    setView((v) => {
      const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.k * factor))
      return { k, x: px - (px - v.x) * (k / v.k), y: py - (py - v.y) * (k / v.k) }
    })
  }
  function zoomCenter(factor) {
    const r = svg.current?.getBoundingClientRect()
    zoomAt(factor, (r?.width || 0) / 2, (r?.height || 0) / 2)
  }

  useEffect(() => {
    const el = svg.current
    const onWheel = (e) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      zoomAt(Math.exp(-e.deltaY * WHEEL_ZOOM_RATE), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Keyboard.
  useEffect(() => {
    function onKey(e) {
      if (typed(e) || !live.current.active) return
      const { doc: d, selection: sel, onChange: change, onSelect: select, placing: place, defs: dd } = live.current
      const mod = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()
      if (e.key === 'Escape') {
        setWireFrom(null)
        if (place) live.current.onCancelPlace?.()
        else select?.(EMPTY)
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && (sel.components.length || sel.wires.length)) {
        e.preventDefault()
        change(removeItems(d, sel.components, sel.wires))
        select?.(EMPTY)
      } else if (!mod && key === 'r') {
        if (place) setOrient((o) => ({ ...o, rotation: (o.rotation + 90) % 360 }))
        else if (sel.components.length) change(rotateComponents(d, sel.components))
      } else if (!mod && key === 'f') {
        if (place) setOrient((o) => ({ ...o, mirror: !o.mirror }))
        else if (sel.components.length) change(mirrorComponents(d, sel.components))
      } else if (mod && key === 'd' && sel.components.length) {
        e.preventDefault()
        const res = duplicateComponents(d, sel.components, (type) => dd[type])
        change(res.doc)
        select?.({ components: res.ids, wires: [] })
      } else if (mod && key === 'c' && sel.components.length) {
        e.preventDefault()
        clipboard.current = { ...copyComponents(d, sel.components), pastes: 0 }
      } else if (mod && key === 'v' && clipboard.current) {
        e.preventDefault()
        const clip = clipboard.current
        clip.pastes += 1
        const res = pasteComponents(d, clip, (type) => dd[type], GRID * 2 * clip.pastes)
        if (res.ids.length) {
          change(res.doc)
          select?.({ components: res.ids, wires: [] })
        }
      } else if (mod && key === 'a') {
        e.preventDefault()
        select?.({ components: d.components.map((c) => c.id), wires: d.wires.map((w) => w.id) })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Pointer.

  // Follows the mouse on the window until the button is let go, so a drag keeps going outside the sheet.
  function startDrag(kind, data, onMove, onUp) {
    drag.current = { kind, ...data }
    const move = (e) => onMove(e)
    const up = (e) => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      const d = drag.current
      drag.current = null
      onUp(e, d)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // Ends a wire from `from` that was dropped or clicked onto blank sheet or another wire.
  //
  // It ends in a junction dot (a Node) there, which cuts and joins a wire it lands on, so the next wire can start from
  // its end. Returns that node's terminal, or null when nothing was made: a part was hit, or the point is the start.
  function dropOnSheet(u, from) {
    const { doc: d, defs: library } = live.current
    const origin = d.components.find((c) => c.id === from.component)
    if (!library?.node || !origin || u.target?.closest?.('[data-comp]')) return null
    const p = sheet(u)
    const x = snap(p.x)
    const y = snap(p.y)
    const start = terminalPoint(origin, from.terminal)
    if (Math.hypot(x - start.x, y - start.y) < GRID / 2) return null
    const placed = addNode(d, library.node, x, y)
    // Aimed at a wire but off it after snapping.
    if (u.target?.closest?.('[data-wire]') && !placed.split) return null
    const node = { component: placed.id, terminal: library.node.terminals?.[0] ?? 'n' }
    live.current.onChange(addWire(placed.doc, from, node))
    return node
  }

  // Middle or right drag: pan the view.
  function startPan(e) {
    const v0 = live.current.view
    startDrag(
      'pan',
      { x: e.clientX, y: e.clientY },
      (m) => {
        const s = drag.current
        setView({ ...v0, x: v0.x + m.clientX - s.x, y: v0.y + m.clientY - s.y })
      },
      () => {},
    )
  }

  // A press on terminal `term` with no wire open. Dragging onto another terminal wires them, and letting go on blank
  // sheet ends the wire in a junction. A click without moving leaves the wire open for a second click.
  function startWire(e, term) {
    setWireFrom(term)
    startDrag(
      'wire',
      { x: e.clientX, y: e.clientY, from: term, moved: false },
      (m) => {
        const s = drag.current
        if (Math.hypot(m.clientX - s.x, m.clientY - s.y) > MOVE_SLOP) s.moved = true
        setCursor(sheet(m))
      },
      (u, s) => {
        const to = terminalOf(u.target)
        if (to && !sameTerminal(to, s.from)) {
          live.current.onChange(addWire(live.current.doc, s.from, to))
          setWireFrom(null)
        } else if (s.moved) {
          // Only a drag closes the wire here. An unmoved click keeps it open.
          setWireFrom(null)
          dropOnSheet(u, s.from)
        }
      },
    )
  }

  // Drags the parts `ids` of document `d`, as it was at the press. The whole drag is one undo step.
  function startMove(e, ids, d) {
    const p0 = sheet(e)
    startDrag(
      'move',
      { x: e.clientX, y: e.clientY, ids, start: d, p0, moved: false },
      (m) => {
        const s = drag.current
        if (!s.moved && Math.hypot(m.clientX - s.x, m.clientY - s.y) <= MOVE_SLOP) return
        s.moved = true
        const p = sheet(m)
        live.current.onChange(dragComponents(s.start, s.ids, p.x - s.p0.x, p.y - s.p0.y), { transient: true })
      },
      (_u, s) => {
        if (s.moved) live.current.onCommit?.()
      },
    )
  }

  // A press on empty sheet rubber-band selects the parts wholly inside the box, adding them to the selection when
  // `additive`. A click without dragging clears the selection unless it is additive.
  function startBoxSelect(e, additive) {
    const p0 = sheet(e)
    setBox({ x0: p0.x, y0: p0.y, x1: p0.x, y1: p0.y })
    startDrag(
      'box',
      { x: e.clientX, y: e.clientY, p0, additive },
      (m) => {
        const p = sheet(m)
        setBox({ x0: drag.current.p0.x, y0: drag.current.p0.y, x1: p.x, y1: p.y })
      },
      (u, s) => {
        setBox(null)
        const p = sheet(u)
        const b = { x0: Math.min(s.p0.x, p.x), y0: Math.min(s.p0.y, p.y), x1: Math.max(s.p0.x, p.x), y1: Math.max(s.p0.y, p.y) }
        const { doc: dd, selection: cur, onSelect: sel2 } = live.current
        if (Math.hypot(u.clientX - s.x, u.clientY - s.y) <= MOVE_SLOP) {
          if (!s.additive) sel2?.(EMPTY)
          return
        }
        const inside = (c) => {
          const w = worldBounds(c)
          return w.x0 >= b.x0 && w.x1 <= b.x1 && w.y0 >= b.y0 && w.y1 <= b.y1
        }
        const ids = dd.components.filter(inside).map((c) => c.id)
        if (s.additive) sel2?.({ components: [...new Set([...cur.components, ...ids])], wires: cur.wires })
        else sel2?.({ components: ids, wires: [] })
      },
    )
  }

  function onMouseDown(e) {
    const { doc: d, selection: sel, onSelect: select, onChange: change, placing: place, wireFrom: from } = live.current
    if (e.button === 1 || e.button === 2) {
      e.preventDefault()
      startPan(e)
      return
    }
    if (e.button !== 0) return
    if (place) {
      const p = sheet(e)
      onPlace?.(snap(p.x), snap(p.y), live.current.orient)
      return
    }
    const term = terminalOf(e.target)
    if (term) {
      e.preventDefault()
      if (from && !sameTerminal(from, term)) {
        change(addWire(d, from, term))
        setWireFrom(null)
        return
      }
      startWire(e, term)
      return
    }
    if (from) {
      // A click on blank sheet while a wire is open ends it in a junction and carries on from there.
      const node = dropOnSheet(e, from)
      if (node) {
        setWireFrom(node)
        setCursor(sheet(e))
        return
      }
    }
    setWireFrom(null)
    const compEl = e.target.closest?.('[data-comp]')
    const additive = e.shiftKey || e.ctrlKey || e.metaKey
    if (compEl) {
      const id = compEl.getAttribute('data-comp')
      if (additive) {
        select?.({ ...sel, components: toggledIn(sel.components, id) })
        return
      }
      const ids = sel.components.includes(id) ? sel.components : [id]
      if (!sel.components.includes(id) || sel.wires.length) select?.({ components: ids, wires: [] })
      startMove(e, ids, d)
      return
    }
    const wireEl = e.target.closest?.('[data-wire]')
    if (wireEl) {
      const id = wireEl.getAttribute('data-wire')
      if (additive) select?.({ ...sel, wires: toggledIn(sel.wires, id) })
      else select?.({ components: [], wires: [id] })
      return
    }
    startBoxSelect(e, additive)
  }

  function onMouseMove(e) {
    if (drag.current) return
    // The cursor is drawn only while placing or wiring. Tracking it otherwise would re-render every component and wire
    // of the sheet on each mouse move.
    if (placing || wireFrom) setCursor(sheet(e))
    else setCursor((c) => (c === null ? c : null))
    const term = terminalOf(e.target)
    setHoverTerm((h) => sameHover(h, term))
  }

  // Drawing.
  const ghost = useMemo(() => {
    if (!placing || !cursor || !defs[placing.type]) return null
    const def = defs[placing.type]
    return {
      id: '',
      type: placing.type,
      x: snap(cursor.x),
      y: snap(cursor.y),
      rotation: orient.rotation,
      mirror: orient.mirror,
      params: { ...defaultParams(def), ...(placing.params || {}) },
    }
  }, [placing, cursor, defs, orient])

  useEffect(() => {
    if (!placing) setOrient({ rotation: 0, mirror: false })
  }, [placing])

  const draftTo = wireFrom && cursor ? cursor : null
  const draftFrom = wireFrom && comps.get(wireFrom.component) ? terminalPoint(comps.get(wireFrom.component), wireFrom.terminal) : null
  const hint = hintFor(placing, wireFrom)

  return (
    <div className="sch-canvas-wrap">
      <svg
        ref={svg}
        className={'sch-canvas' + (placing ? ' placing' : '')}
        data-testid="schematic-canvas"
        role="application"
        aria-label="Schematic sheet"
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseLeave={() => {
          setCursor(null)
          setHoverTerm(null)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          if (placing) onCancelPlace?.()
        }}
        onDoubleClick={(e) => {
          const wireEl = e.target.closest?.('[data-wire]')
          if (wireEl) onChange(toggleRoute(doc, wireEl.getAttribute('data-wire')))
        }}
      >
        <defs>
          <pattern id="sch-grid" width={GRID} height={GRID} patternUnits="userSpaceOnUse">
            <circle cx={0} cy={0} r={0.9} className="sch-grid-dot" />
          </pattern>
        </defs>
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          <rect x={-4000} y={-4000} width={8000} height={8000} fill="url(#sch-grid)" className="sch-bg" />

          {doc.wires.map((w) => {
            const ends = wireEnds(comps, w)
            if (!ends) return null
            const pts = pointsAttr(wirePoints(...ends, w.route))
            return (
              <g key={w.id} data-wire={w.id} className={'sch-wire' + (selectedWires.has(w.id) ? ' selected' : '')}>
                <polyline points={pts} className="sch-wire-hit" />
                <polyline points={pts} className="sch-wire-line" />
              </g>
            )
          })}

          {doc.components.map((c) => {
            const b = localBounds(c.type, c.params)
            const value = labels.shown.find((l) => l.id === c.id)?.value
            const at = labels.at.get(c.id)
            const cls = 'sch-comp' + (selected.has(c.id) ? ' selected' : '') + (errorComponent === c.id ? ' error' : '')
            return (
              <g key={c.id} className={cls} data-comp={c.id}>
                <g transform={symbolTransform(c)}>
                  <rect x={b.x0} y={b.y0} width={b.x1 - b.x0} height={b.y1 - b.y0} className="sch-hit" />
                  <g className="sch-symbol">
                    <SchematicSymbol comp={c} />
                  </g>
                </g>
                {at && (
                  <text x={at.x} y={at.y} textAnchor={at.anchor} className="sch-label">
                    {c.id}
                    {value && <tspan className="sch-value"> {value}</tspan>}
                  </text>
                )}
              </g>
            )
          })}

          {doc.components.flatMap((c) =>
            worldTerminals(c).map((t) => {
              const key = `${c.id}:${t.id}`
              const wired = connected.has(key)
              const active = wireFrom && sameTerminal(wireFrom, { component: c.id, terminal: t.id })
              const hot = hoverTerm && termKey(hoverTerm) === key
              return (
                <g
                  key={key}
                  data-terminal={key}
                  className={'sch-term' + (wired ? ' wired' : '') + (active ? ' active' : '') + (hot ? ' hot' : '')}
                >
                  <circle cx={t.x} cy={t.y} r={9} className="sch-term-hit" />
                  <circle cx={t.x} cy={t.y} r={wired ? 3 : 3.6} className="sch-term-dot" />
                  <title>{`${c.id} terminal ${t.id}`}</title>
                </g>
              )
            }),
          )}

          {draftFrom && draftTo && (
            <polyline
              className="sch-draft"
              points={pointsAttr(wirePoints(draftFrom, { x: snap(draftTo.x), y: snap(draftTo.y) }))}
            />
          )}

          {ghost && (
            <g className="sch-ghost" transform={symbolTransform(ghost)} pointerEvents="none">
              <g className="sch-symbol">
                <SchematicSymbol comp={ghost} />
              </g>
            </g>
          )}

          {box && (
            <rect
              className="sch-box"
              x={Math.min(box.x0, box.x1)}
              y={Math.min(box.y0, box.y1)}
              width={Math.abs(box.x1 - box.x0)}
              height={Math.abs(box.y1 - box.y0)}
            />
          )}
        </g>
      </svg>
      <div className="sch-zoom">
        <button type="button" className="sch-zoom-btn" onClick={() => zoomCenter(1.25)} aria-label="Zoom in" title="Zoom in">
          <ZoomIn size={16} />
        </button>
        <button type="button" className="sch-zoom-btn" onClick={() => zoomCenter(0.8)} aria-label="Zoom out" title="Zoom out">
          <ZoomOut size={16} />
        </button>
        <button type="button" className="sch-zoom-btn" onClick={fit} aria-label="Fit to window" title="Fit to window">
          <Maximize2 size={16} />
        </button>
      </div>
      <div className="sch-hint" aria-live="polite">
        {hint}
      </div>
    </div>
  )
}
