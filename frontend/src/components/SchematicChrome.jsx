import { useState } from 'react'
import { AlertTriangle, FilePlus2, FlipHorizontal2, FolderOpen, ImageDown, Redo2, RotateCw, Save, Square, Trash2, Undo2, X } from 'lucide-react'
import { exportSchematic, fileStem } from '../utils/svgExport.js'
import SchematicCanvas from './SchematicCanvas.jsx'
import SchematicSymbol from './SchematicSymbols.jsx'
import SplitHandle from './SplitHandle.jsx'
import {
  connectedTerminals,
  duplicateComponents,
  mirrorComponents,
  rotateComponents,
  setParam,
  termKey,
  toggleRoute,
} from '../utils/schematicDoc.js'
import { localBounds, prettyUnit, terminalLayout } from '../utils/schematicSymbols.js'
import { fmt } from '../utils/results.js'

// The parts of a Schematic engine's page that look the same for every engine: the library palette, the name and file
// bar, the sheet with the analysis below it, the properties panel and the notices. They take what the engine's library
// says (`defs`) and its sheet state (hooks/useSchematicSheet.js). What a part means electrically is the engine's own.

const ICON_PAD = 4 // sheet units of margin around a palette icon
const ICON_HALF_WIDTH = 40 // sheet units; narrow symbols are widened to this so every icon draws at the same scale
const ICON_PARAMS = { nports: 2, n: '4', num: '1' } // parameters that give multi-port symbols a typical look

/** A part's symbol drawn small for the palette. */
function PaletteIcon({ def }) {
  const comp = { type: def.type, x: 0, y: 0, rotation: 0, mirror: false, params: { ...ICON_PARAMS } }
  const bounds = localBounds(def.type, comp.params)
  const x0 = Math.min(bounds.x0, -ICON_HALF_WIDTH)
  const x1 = Math.max(bounds.x1, ICON_HALF_WIDTH)
  const viewBox = `${x0 - ICON_PAD} ${bounds.y0 - ICON_PAD} ${x1 - x0 + 2 * ICON_PAD} ${bounds.y1 - bounds.y0 + 2 * ICON_PAD}`
  return (
    <svg className="sch-palette-icon" viewBox={viewBox} aria-hidden="true">
      <g className="sch-symbol">
        <SchematicSymbol comp={comp} />
      </g>
    </svg>
  )
}

/**
 * The library palette: every part of the engine's catalog, grouped by category.
 *
 * Clicking a part starts placing it on the sheet; clicking it again cancels.
 *
 * @param {object} props
 * @param {object} props.sheet the sheet state from hooks/useSchematicSheet.js.
 */
export function Palette({ sheet }) {
  const { catalog, catalogError, placing, setPlacing, startPlacing } = sheet
  const groups = catalog ? catalog.categories.map((c) => [c, catalog.components.filter((d) => d.category === c)]) : []

  return (
    <div className="sch-palette">
      {groups.map(([category, items]) => (
        <section key={category}>
          <h3>{category}</h3>
          <div className="sch-palette-grid">
            {items.map((d) => (
              <button
                key={d.type}
                type="button"
                data-tour={`palette-${d.type}`}
                className={'sch-palette-item' + (placing?.type === d.type ? ' active' : '')}
                onClick={() => (placing?.type === d.type ? setPlacing(null) : startPlacing(d))}
                title={d.description}
                aria-pressed={placing?.type === d.type}
              >
                <PaletteIcon def={d} />
                <span>{d.label}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
      {!catalog && !catalogError && <p className="muted">Loading components…</p>}
    </div>
  )
}

/**
 * The Stop button of a running solve.
 *
 * The caller shows it only while something runs. Once pressed, it stays disabled until the stop request answers; the
 * solve's own request then answers as stopped.
 *
 * @param {object} props
 * @param {() => Promise<void>} props.onStop asks the engine's backend to stop the solve.
 * @param {string} [props.label] the button text.
 * @param {boolean} [props.small] whether to draw the small button.
 */
export function StopButton({ onStop, label = 'Stop', small = true }) {
  const [asked, setAsked] = useState(false)

  async function stop() {
    setAsked(true)
    try {
      await onStop()
    } finally {
      setAsked(false)
    }
  }

  return (
    <button
      type="button"
      className={`btn btn-danger${small ? ' btn-small' : ''}`}
      disabled={asked}
      title="Stop this solve (what it has not finished is not kept)"
      onClick={stop}
    >
      <Square size={small ? 12 : 13} fill="currentColor" /> {asked ? 'Stopping…' : label}
    </button>
  )
}

/**
 * The Export menu: the circuit alone, in the light theme, as a PNG or SVG picture (utils/svgExport.js).
 *
 * The sheet is found in the DOM, because the bar and the sheet of one engine's page share a `.sch-engine` element.
 */
function ExportMenu({ name, onError }) {
  const [open, setOpen] = useState(false)
  const save = async (event, format) => {
    setOpen(false)
    const sheet = event.currentTarget.closest('.sch-engine')?.querySelector('svg.sch-canvas')
    if (!sheet) return
    try {
      await exportSchematic(sheet, `${fileStem(name, 'schematic')}_schematic`, format)
    } catch (err) {
      onError?.(`Could not export the schematic: ${err.message}`)
    }
  }
  return (
    <span className="sch-export-menu">
      <button type="button" className="btn btn-small" aria-expanded={open} onClick={() => setOpen(!open)} title="Export the schematic as a picture (for a document or slides)">
        <ImageDown size={14} /> Export
      </button>
      {open && (
        <span className="sch-export-list" role="menu">
          <button type="button" role="menuitem" onClick={(e) => save(e, 'png')}>
            Schematic as PNG
          </button>
          <button type="button" role="menuitem" onClick={(e) => save(e, 'svg')}>
            Schematic as SVG (vector)
          </button>
        </span>
      )}
    </span>
  )
}

/**
 * The bar above the sheet: the schematic's name, New, Undo, Redo, Save, Open, Export and Close.
 *
 * @param {object} props
 * @param {object} props.sheet the sheet state from hooks/useSchematicSheet.js.
 * @param {string} props.noun the engine's name for its schematics, used in titles and the file name.
 * @param {React.ReactNode} [props.children] whatever the engine puts at the right end of the bar.
 */
export function SheetBar({ sheet, noun, children }) {
  const { doc, set, commit, h, docs, refreshDocs, newSchematic, closeSchematic, saveDoc, openDoc, undo, redo } = sheet
  return (
    <div className="sch-bar">
      <label className="sch-name">
        <span className="muted">Name</span>
        <input
          className="sim-input"
          value={doc.name}
          onChange={(e) => set({ ...doc, name: e.target.value }, { transient: true })}
          onBlur={commit}
          aria-label="Schematic name"
          spellCheck={false}
        />
      </label>
      <div className="sch-actions">
        <button type="button" className="btn btn-small" onClick={newSchematic} title={`New ${noun} schematic`}>
          <FilePlus2 size={14} /> New
        </button>
        <button type="button" className="btn btn-small" onClick={undo} disabled={!h.canUndo} title="Undo (Ctrl+Z)" aria-label="Undo">
          <Undo2 size={14} />
        </button>
        <button type="button" className="btn btn-small" onClick={redo} disabled={!h.canRedo} title="Redo (Ctrl+Y)" aria-label="Redo">
          <Redo2 size={14} />
        </button>
        <button type="button" className="btn btn-small" onClick={saveDoc} title={`Save to the schematics folder as ${doc.name}.${noun}.schematic.json`}>
          <Save size={14} /> Save
        </button>
        <label className="sch-open" title={`Open a saved ${noun} schematic`}>
          <FolderOpen size={14} />
          <select value="" onChange={(e) => openDoc(e.target.value)} aria-label="Open a saved schematic" onFocus={refreshDocs}>
            <option value="">Open…</option>
            {docs.map((d) => (
              <option key={d.path} value={d.path}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <ExportMenu name={doc.name} onError={(text) => sheet.setNotice({ kind: 'error', text })} />
        <button
          type="button"
          className="btn btn-small"
          onClick={closeSchematic}
          title={`Close this ${noun} schematic: the sheet is blank again (a saved file is not changed; unsaved changes are asked about)`}
        >
          <X size={14} /> Close
        </button>
      </div>
      {children}
    </div>
  )
}

/**
 * The sheet, a handle that moves the boundary, and the engine's analysis below it.
 *
 * @param {object} props
 * @param {object} props.sheet the sheet state from hooks/useSchematicSheet.js.
 * @param {boolean} props.active whether the sheet takes keyboard shortcuts.
 * @param {number|null} props.split the sheet's share of the column (hooks/useSplit.js), or null for the default.
 * @param {(fraction: number|null) => void} props.onSplit receives a new split.
 * @param {string} [props.errorComponent] id of the part outlined as the one a problem is about.
 * @param {string} props.className the column's classes: 'sch-center', plus 'hb-mode' for an analysis that needs room.
 * @param {React.ReactNode} props.children the engine's analysis.
 */
export function SheetAndAnalysis({ sheet, active, split, onSplit, errorComponent, className, children }) {
  const { doc, set, commit, defs, selection, setSelection, placing, setPlacing, fitKey } = sheet
  return (
    <div className={className} style={split === null ? undefined : { '--sch-split': `${(split * 100).toFixed(1)}%` }}>
      <SchematicCanvas
        doc={doc}
        defs={defs}
        active={active}
        selection={selection}
        onSelect={setSelection}
        onChange={set}
        onCommit={commit}
        placing={placing && defs[placing.type] ? placing : null}
        onPlace={sheet.place}
        onCancelPlace={() => setPlacing(null)}
        errorComponent={errorComponent}
        fitKey={fitKey}
      />

      <SplitHandle fraction={split} onChange={onSplit} label="Resize the sheet and the results" />

      <section className="sch-results" aria-label="Analysis">
        {children}
      </section>
    </div>
  )
}

/**
 * The banners above the sheet: a failed library load and the last notice.
 *
 * @param {object} props
 * @param {object} props.sheet the sheet state from hooks/useSchematicSheet.js.
 */
export function Notices({ sheet }) {
  const { catalogError, setNotice, notice, loadCatalog } = sheet
  return (
    <>
      {catalogError && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={16} /> Could not load the component library: {catalogError}
          <button type="button" className="btn btn-small" onClick={loadCatalog}>
            Retry
          </button>
        </div>
      )}
      {notice && (
        <div className={'banner ' + (notice.kind === 'error' ? 'banner-error' : 'banner-info')} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.kind === 'error' && <AlertTriangle size={16} />} {notice.text}
          <button type="button" className="banner-close" aria-label="Dismiss" onClick={() => setNotice(null)}>
            ×
          </button>
        </div>
      )}
    </>
  )
}

/** The options of a choice parameter, or the parts of the sheet a component parameter may name. */
function paramOptions(spec, doc) {
  if (spec.kind === 'choice') return spec.options.map((o) => ({ value: o.value, label: o.label }))
  return doc.components.filter((c) => spec.of.includes(c.type)).map((c) => ({ value: c.id, label: c.id }))
}

/** One parameter of the selected part: a file path, a choice, a reference to another part, or a value. */
function ParamRow({ spec, value, onChange, onCommit, onPick, doc }) {
  const unit = prettyUnit(spec.unit)
  if (spec.kind === 'path') {
    return (
      <div className="sch-field">
        <span className="sch-field-label">{spec.label}</span>
        <div className="sch-path">
          <span className="sch-path-text" title={value}>
            {value || 'none'}
          </span>
          <button type="button" className="btn btn-small" onClick={onPick}>
            Choose…
          </button>
        </div>
      </div>
    )
  }
  if (spec.kind === 'choice' || spec.kind === 'component') {
    const options = paramOptions(spec, doc)
    return (
      <label className="sch-field">
        <span className="sch-field-label">{spec.label}</span>
        <span className="sch-field-input">
          <select
            className="sim-input"
            value={value ?? ''}
            onChange={(e) => {
              onChange(e.target.value)
              onCommit()
            }}
            aria-label={spec.label}
          >
            {spec.kind === 'component' && <option value="">Choose…</option>}
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </span>
      </label>
    )
  }
  return (
    <label className="sch-field">
      <span className="sch-field-label">{spec.label}</span>
      <span className="sch-field-input">
        <input
          className="sim-input"
          value={value ?? ''}
          readOnly={spec.readonly}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onCommit}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          aria-label={spec.label}
          spellCheck={false}
        />
        {unit && <span className="sim-unit">{unit}</span>}
      </span>
    </label>
  )
}

/** The part's name, renamed on blur; a refused name stays in the field with the reason below it. */
function IdField({ id, onRename }) {
  const [text, setText] = useState(id)
  const [error, setError] = useState('')
  function apply() {
    if (text === id) {
      setError('')
      return
    }
    const refusal = onRename(text)
    if (refusal) setError(refusal)
  }
  return (
    <label className="sch-field">
      <span className="sch-field-label">Name</span>
      <span className="sch-field-input">
        <input
          className={'sim-input' + (error ? ' invalid' : '')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={apply}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') {
              setText(id)
              setError('')
            }
          }}
          aria-label="Component name"
          spellCheck={false}
        />
      </span>
      {error && <span className="sim-error">{error}</span>}
    </label>
  )
}

/** The part's terminals, with the ones not wired yet marked. */
function TerminalList({ comp, doc }) {
  const terms = terminalLayout(comp.type, comp.params)
  if (!terms.length) return null
  const wired = connectedTerminals(doc)
  return (
    <p className="muted sch-terms">
      Terminals:{' '}
      {terms.map((t, i) => {
        const free = !wired.has(termKey({ component: comp.id, terminal: t.id }))
        return (
          <span key={t.id} className={free ? 'sch-term-free' : ''}>
            {i > 0 && ', '}
            {t.id}
            {free ? ' (not wired)' : ''}
          </span>
        )
      })}
    </p>
  )
}

/**
 * The right-hand panel: the selected part's parameters, actions on several parts, a wire, or the engine's help.
 *
 * While something is selected the panel has a close button at the top right. It clears the selection, and with it the
 * panel's content: the engine's help comes back, and on the scikit-rf page the column itself goes. Esc on the sheet
 * does the same.
 *
 * @param {object} props
 * @param {object} props.sheet the sheet state from hooks/useSchematicSheet.js.
 * @param {Array<{label: string, value: number|null, unit: string}>} [props.derived] read-outs of the selected part.
 * @param {(id: string) => void} [props.onPick] chooses the file of a path parameter of part `id`.
 * @param {React.ReactNode} [props.help] what the panel shows while nothing is selected.
 */
export function Properties(props) {
  const { selection, setSelection } = props.sheet
  const any = selection.components.length > 0 || selection.wires.length > 0

  return (
    <>
      {any && (
        <button
          type="button"
          className="sch-props-close"
          aria-label="Close the properties"
          title="Close (clears the selection)"
          onClick={() => setSelection({ components: [], wires: [] })}
        >
          <X size={16} />
        </button>
      )}
      <PropertiesBody {...props} />
    </>
  )
}

/** The content of the properties panel for the current selection. */
function PropertiesBody({ sheet, derived = [], onPick, help }) {
  const { doc, set, commit, defs, selection, setSelection, selectedComp, selectedWire, renameSelected, deleteSelection } = sheet
  if (selectedComp && defs[selectedComp.type]) {
    const def = defs[selectedComp.type]
    return (
      <section>
        <h2>{def.label}</h2>
        <p className="muted sch-desc">{def.description}</p>
        <IdField key={selectedComp.id} id={selectedComp.id} onRename={renameSelected} />
        {def.params.map((spec) => (
          <ParamRow
            key={spec.key}
            spec={spec}
            doc={doc}
            value={selectedComp.params[spec.key]}
            onChange={(v) => set(setParam(doc, selectedComp.id, spec.key, v), { transient: true })}
            onCommit={commit}
            onPick={() => onPick?.(selectedComp.id)}
          />
        ))}
        {derived.length > 0 && (
          <dl className="sch-derived">
            {derived.map((d) => (
              <div key={d.label}>
                <dt>{d.label}</dt>
                <dd>{d.value === null ? 'open' : `${fmt(d.value, 5)} ${d.unit}`.trim()}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className="sch-prop-actions">
          <button type="button" className="btn btn-small" onClick={() => set(rotateComponents(doc, [selectedComp.id]))} title="Rotate (R)">
            <RotateCw size={14} /> Rotate
          </button>
          <button type="button" className="btn btn-small" onClick={() => set(mirrorComponents(doc, [selectedComp.id]))} title="Mirror (F)">
            <FlipHorizontal2 size={14} /> Mirror
          </button>
          <button type="button" className="btn btn-small btn-danger" onClick={deleteSelection} title="Delete (Del)">
            <Trash2 size={14} /> Delete
          </button>
        </div>
        <TerminalList comp={selectedComp} doc={doc} />
      </section>
    )
  }
  if (selection.components.length > 1) {
    return (
      <section>
        <h2>{selection.components.length} components</h2>
        <div className="sch-prop-actions">
          <button type="button" className="btn btn-small" onClick={() => set(rotateComponents(doc, selection.components))}>
            <RotateCw size={14} /> Rotate
          </button>
          <button type="button" className="btn btn-small" onClick={() => set(mirrorComponents(doc, selection.components))}>
            <FlipHorizontal2 size={14} /> Mirror
          </button>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              const copy = duplicateComponents(doc, selection.components, (t) => defs[t])
              set(copy.doc)
              setSelection({ components: copy.ids, wires: [] })
            }}
          >
            Duplicate
          </button>
          <button type="button" className="btn btn-small btn-danger" onClick={deleteSelection}>
            <Trash2 size={14} /> Delete
          </button>
        </div>
      </section>
    )
  }
  if (selectedWire) {
    return (
      <section>
        <h2>Wire {selectedWire.id}</h2>
        <p className="muted">
          {selectedWire.a.component}.{selectedWire.a.terminal} → {selectedWire.b.component}.{selectedWire.b.terminal}
        </p>
        <div className="sch-prop-actions">
          <button type="button" className="btn btn-small" onClick={() => set(toggleRoute(doc, selectedWire.id))} title="Or double-click the wire">
            Flip bend
          </button>
          <button type="button" className="btn btn-small btn-danger" onClick={deleteSelection}>
            <Trash2 size={14} /> Delete
          </button>
        </div>
      </section>
    )
  }
  return help
}
