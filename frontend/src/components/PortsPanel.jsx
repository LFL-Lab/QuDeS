import { useState } from 'react'
import { AlertTriangle, ArrowLeftRight, Loader2, Slash, Trash2 } from 'lucide-react'
import './JunctionPanel.css'
import './PortsPanel.css'

/**
 * A number cell committed on blur or Enter. It takes positive numbers unless `allowZero` or `allowNegative` widen it.
 *
 * With `optional`, clearing the cell commits null, which puts the value back to its default.
 */
function NumberCell({ value, onCommit, label, disabled, allowZero = false, allowNegative = false, optional = false,
  placeholder }) {
  const shown = value == null ? '' : String(value)
  const [text, setText] = useState(shown)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(shown)
  }
  function commit() {
    if (optional && text.trim() === '') {
      if (value != null) onCommit(null)
      return
    }
    const number = Number(text)
    const inRange = allowNegative || (allowZero ? number >= 0 : number > 0)
    const ok = Number.isFinite(number) && text.trim() !== '' && inRange
    if (ok && number !== value) onCommit(number)
    else setText(shown)
  }
  return (
    <input
      className="jj-num"
      type="number"
      step="any"
      value={text}
      aria-label={label}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
}

/** A port's name, committed on blur or Enter when it is not blank. */
function NameCell({ value, onCommit, disabled }) {
  const [text, setText] = useState(value)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(value)
  }
  function commit() {
    const name = text.trim()
    if (name && name !== value) onCommit(name)
    else setText(value)
  }
  return (
    <input
      className="jj-num port-name"
      value={text}
      aria-label="Port name"
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
}

const KIND_LABEL = {
  line: 'lumped · drawn',
  edge: 'lumped · from edge',
  wave: 'wave',
}

function kindOf(p) {
  return p.kind === 'wave' ? 'wave' : p.method
}

// Size fields per kind: [key, label, title].
const SIZE_FIELDS = {
  line: [['width_um', 'Width', 'Width of the port rectangle across the drawn line']],
  edge: [['length_um', 'Length', 'How far the port reaches out from the edge (proposed: to the ground plane)']],
  wave: [
    ['width_um', 'Width', 'Along the chip edge'],
    ['height_um', 'Height', 'In z: from the bottom z up, or centered on the metal when that is blank'],
    ['z0_um', 'Bottom z', 'Where the port starts in z, in µm with the substrate top at 0 (e.g. minus the substrate thickness: its bottom). Blank: centered on the metal', { optional: true, allowNegative: true, allowZero: true, placeholder: 'centered' }],
  ],
}

const PORT_TOOL_HINTS = {
  'lumped-line': 'Click the two ends of the port line (signal to ground); it becomes a rectangle - set its width here.',
  'lumped-edge': 'Click a metal edge, e.g. a launch pad end: the port extends from it, in-plane, to the ground plane.',
  wave: 'Click a CPW end (or the chip outline) on the edge of the chip region: the wave port stands on that edge.',
  'wave-line': 'Click the two ends of the integration line, in the x-y plane (e.g. trace to ground across the gap). Wave ports use it along the port edge; lumped ports need both ends on the port.',
}

/** What the integration line cell says: drawn, automatic, or none for a wave port with no CPW under it. */
function lineLabel(p) {
  if (p.line_user) return 'drawn'
  if (p.kind === 'wave') return p.line ? 'auto (right gap)' : 'none'
  return 'auto (body -> ground)'
}

function lineTitle(p) {
  if (p.line_user) return 'Drawn in the viewer'
  if (p.kind === 'wave') {
    if (p.line) return "Default: across the CPW's right-hand gap (looking at the port from outside the chip), from the center trace's edge to the ground"
    return 'No CPW found under the port - draw the line'
  }
  return 'Default: from the body (signal metal) toward the ground plane. Flip reverses it'
}

function drawLineTitle(p, drawing) {
  if (drawing) return 'Stop drawing (Esc)'
  if (p.kind === 'wave') return 'Draw the integration line in the viewer (two clicks, in the x-y plane); it is used along the port edge'
  return 'Draw the integration line in the viewer (two clicks, on the port): its direction sets the current direction'
}

/**
 * The driven-modal ports drawn in the viewer with the Port tool (P).
 *
 * Lumped ports come from a drawn line plus a width, or from a metal edge extended to ground. Wave ports stand on the
 * chip region's edge. Each is renormalized and de-embedded as set here (services/ports.py describes them, ansys_build builds them).
 * A port has no mesh settings: fine meshing is a rule in the Fine mesh list (Port mode and the Fine mesh button).
 *
 * @param {object} props
 * @param {object[]} props.ports The ports.
 * @param {boolean} props.busy Disables the controls while the model is updated.
 * @param {string|null} props.error An error to show under the table.
 * @param {(ports: object[]) => void} props.onChange Receives the edited ports.
 * @param {string|null} props.highlight The port hovered, highlighted in the viewer.
 * @param {(id: string|null) => void} props.onHighlight Sets the hovered port.
 * @param {string|null} props.tool The active port tool, which picks the hint shown.
 * @param {string|null} [props.lineFor] The port whose integration line is being drawn.
 * @param {(id: string) => void} [props.onDrawLine] Starts or stops drawing a port's integration line.
 * @param {string|null} [props.selected] The port pinned by a click.
 * @param {(id: string|null) => void} [props.onSelect] Pins a port, or lets it go with null.
 * @param {boolean} [props.terminal] The simulation built is Driven Terminal. A wave port then has no integration line,
 *   because it refers to the ground its face cuts (ansys_build.wave_reference), so none is shown or drawn for it.
 */
export default function PortsPanel({
  ports, busy, error, onChange, highlight, onHighlight, tool, lineFor = null, onDrawLine = () => {},
  selected = null, onSelect = () => {}, terminal = false,
}) {
  // Clicking a row keeps its port highlighted in the viewer, and clicking again lets go. Clicks on its inputs and
  // buttons do not.
  const pin = (id) => (e) => {
    if (e.target.closest('input, button, label, a')) return
    onSelect(selected === id ? null : id)
  }
  const shown = highlight ?? selected
  const set = (id, patch) => onChange(ports.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  const hasWave = ports.some((p) => p.kind === 'wave')
  return (
    <div className="jj-panel ports-panel">
      <div className="jj-panel-head">
        <p className="sim-hint">
          {tool
            ? PORT_TOOL_HINTS[tool]
            : 'Use the Port tool (P) in the viewer: draw a lumped port, extend a metal edge to ground, or place a wave port on the chip region edge.'}
        </p>
        {busy && <Loader2 size={14} className="spin" />}
      </div>
      {ports.length > 0 && (
        <div className="jj-table-scroll">
          <table className="jj-table ports-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Size (µm)</th>
                <th title="Renormalize the port to this impedance">Renormalize</th>
                <th title="De-embed the port (wave ports: by this distance, HFSS's sign convention)">De-embed</th>
                <th title="The integration line - automatic (wave: trace edge to ground; lumped: body to ground, Flip reverses it) or drawn in the viewer">
                  Integration line
                </th>
                <th />
              </tr>
            </thead>
            <tbody>
              {ports.map((p) => {
                const k = kindOf(p)
                return [
                  <tr
                    key={p.id}
                    data-tour="port-row"
                    className={(shown === p.id ? 'highlight' : '') + (selected === p.id ? ' selected' : '') +
                      (p.error ? ' port-bad' : '')}
                    onMouseEnter={() => onHighlight(p.id)}
                    onMouseLeave={() => onHighlight(null)}
                    onClick={pin(p.id)}
                    title="Click to keep it highlighted in the viewer"
                  >
                    <td>
                      <NameCell value={p.name} disabled={!!busy} onCommit={(v) => set(p.id, { name: v })} />
                    </td>
                    <td className="muted" data-tour="port-type-cell">{KIND_LABEL[k]}</td>
                    <td>
                      <span className="port-sizes">
                        {SIZE_FIELDS[k].map(([key, label, title, opts = {}]) => (
                          <label key={key} title={title}>
                            <span className="muted">{label}</span>
                            <NumberCell value={p[key]} label={`${p.name} ${label.toLowerCase()}`} disabled={!!busy}
                              {...opts} onCommit={(v) => set(p.id, { [key]: v })} />
                          </label>
                        ))}
                      </span>
                    </td>
                    <td>
                      <span className="port-sizes">
                        <input type="checkbox" checked={!!p.renormalize} disabled={!!busy}
                          aria-label={`Renormalize ${p.name}`} onChange={(e) => set(p.id, { renormalize: e.target.checked })} />
                        <NumberCell value={p.impedance_ohm} label={`${p.name} impedance`} disabled={!!busy || !p.renormalize}
                          onCommit={(v) => set(p.id, { impedance_ohm: v })} />
                        <span className="muted">Ω</span>
                      </span>
                    </td>
                    <td>
                      <span className="port-sizes">
                        <input type="checkbox" checked={!!p.deembed} disabled={!!busy}
                          aria-label={`De-embed ${p.name}`} onChange={(e) => set(p.id, { deembed: e.target.checked })} />
                        {p.kind === 'wave' && (
                          <>
                            <NumberCell value={p.deembed_um ?? 0} label={`${p.name} de-embed distance`}
                              disabled={!!busy || !p.deembed} allowNegative
                              onCommit={(v) => set(p.id, { deembed_um: v })} />
                            <span className="muted">µm</span>
                          </>
                        )}
                      </span>
                    </td>
                    <td>
                      {terminal && p.kind === 'wave' ? (
                        <span className="muted" data-tour="port-no-line"
                          title="Driven Terminal: a wave port has no integration line - each conductor its face cuts is a terminal, referred to the ground there">
                          not used (terminal)
                        </span>
                      ) : (
                      <span className="port-sizes">
                        <span className="muted" title={lineTitle(p)}>
                          {lineLabel(p)}
                        </span>
                        <button type="button" className={'btn btn-small' + (lineFor === p.id ? ' active' : '')}
                          disabled={!!busy} aria-pressed={lineFor === p.id} onClick={() => onDrawLine(p.id)} data-tour="port-draw-line"
                          title={drawLineTitle(p, lineFor === p.id)}>
                          <Slash size={12} /> {lineFor === p.id ? 'Drawing…' : 'Draw'}
                        </button>
                        {p.line_user && (
                          <button type="button" className="link-btn" disabled={!!busy} data-tour="port-line-auto"
                            title={p.kind === 'wave' ? 'Back to the automatic line (trace edge to ground)'
                              : 'Back to the automatic line (body to ground)'}
                            onClick={() => set(p.id, { line_user: null })}>auto</button>
                        )}
                        {p.kind === 'lumped' && !p.line_user && (
                          <button type="button" className={'icon-btn' + (p.line_flip ? ' active' : '')} disabled={!!busy}
                            aria-label={`Flip the integration line of ${p.name}`} aria-pressed={!!p.line_flip}
                            title="Flip the direction of the line (default: body to ground)"
                            onClick={() => set(p.id, { line_flip: !p.line_flip })}>
                            <ArrowLeftRight size={13} />
                          </button>
                        )}
                      </span>
                      )}
                    </td>
                    <td>
                      <button type="button" className="icon-btn" disabled={!!busy} aria-label={`Delete ${p.name}`}
                        title="Remove this port" onClick={() => onChange(ports.filter((x) => x.id !== p.id))}>
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>,
                  p.error && (
                    <tr key={`${p.id}-err`} className="port-error-row">
                      <td colSpan={7}>
                        <span className="shape-error">
                          <AlertTriangle size={12} /> {p.name}: {p.error}
                        </span>
                      </td>
                    </tr>
                  ),
                ]
              })}
            </tbody>
          </table>
        </div>
      )}
      {hasWave && (
        <p className="hint">
          Wave ports sit on the vacuum box&apos;s face, so the box must end at the chip edge there: keep the Model tab&apos;s
          margin at 0 on that side.
        </p>
      )}
      {error && <p className="shape-error">{error}</p>}
    </div>
  )
}
