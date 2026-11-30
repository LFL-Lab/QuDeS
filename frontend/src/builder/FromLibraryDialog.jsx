import { useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import { TARGETS } from '../sketch/model.js'

// Starting a component from one already in a library. The user picks the tool and the component and optionally sets its
// parameters. The builder then gets what that component draws as its own shapes and pins (POST /sketch/from-library),
// ready to change, parameterize and save as a new component.

const clean = (m) => stripStatusLoose(String(m ?? ''))

/** A parameter's value as its text field shows it. */
function shown(p, v) {
  if (v === undefined || v === null) return ''
  if (p.type === 'json' && typeof v !== 'string') return JSON.stringify(v)
  return String(v)
}

/** A parameter's value from its field's text: the inverse of shown. A blank number is null, text that is no number is NaN. */
function parsed(p, text) {
  if (p.type === 'number') return text.trim() === '' ? null : Number(text)
  if (p.type === 'integer') return text.trim() === '' ? null : Math.round(Number(text))
  if (p.type === 'json') {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

/** One parameter's field, by the parameter's type. It shows the default until a value is given. */
function ParamField({ p, value, onChange }) {
  const label = `${p.name}${p.unit ? ` (${p.unit})` : ''}`
  if (p.type === 'boolean') {
    return (
      <label className="bfl-param bfl-check">
        <input type="checkbox" checked={Boolean(value ?? p.default)} onChange={(e) => onChange(e.target.checked)} aria-label={p.name} /> {label}
      </label>
    )
  }
  if (p.type === 'choice') {
    return (
      <label className="bfl-param">
        {label}
        <select className="sim-input" aria-label={p.name} value={value ?? p.default ?? ''} onChange={(e) => onChange(e.target.value)}>
          {(p.choices ?? []).map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      </label>
    )
  }
  if (p.type === 'pair') {
    const pair = value ?? p.default ?? [0, 0]
    // The text of each part is kept as typed ("3." and "-" on the way to a number); Start reads the numbers.
    const setPart = (index, text) => {
      if (index) onChange([pair[0], text])
      else onChange([text, pair[1]])
    }
    return (
      <label className="bfl-param">
        {label}
        <span className="bfl-pair">
          {[0, 1].map((index) => (
            <input
              key={index}
              className="sim-input"
              aria-label={`${p.name} ${index ? 'second' : 'first'}`}
              value={String(pair[index])}
              onChange={(e) => setPart(index, e.target.value)}
            />
          ))}
        </span>
      </label>
    )
  }
  return (
    <label className="bfl-param" title={p.label || undefined}>
      {label}
      <input className="sim-input" aria-label={p.name} value={shown(p, value ?? p.default)} onChange={(e) => onChange(e.target.value.trim() === '' && p.type !== 'string' ? null : e.target.value)} />
    </label>
  )
}

/** Tells whether a library component matches the lowercased search text by name or category. */
function matchesQuery(component, query) {
  if (!query) return true
  return component.name.toLowerCase().includes(query) || (component.category ?? '').toLowerCase().includes(query)
}

/**
 * The dialog that starts a new component from a library component.
 *
 * @param {object} props
 * @param {string} [props.initialTool='metal'] the library shown first: a TARGETS id
 * @param {(definition: object, warnings: string[], source: {tool: string, component: string}) => void} props.onStart
 *   called with the new definition once the backend has made it
 * @param {() => void} props.onClose called by Cancel
 */
export default function FromLibraryDialog({ initialTool = 'metal', onStart, onClose }) {
  const [tool, setTool] = useState(initialTool)
  const [lib, setLib] = useState({ tool: null, components: null, error: null })
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState(null)
  const [values, setValues] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    let live = true
    setLib({ tool, components: null, error: null })
    setPicked(null)
    api.layout
      .library(tool)
      .then((r) => {
        if (live) setLib({ tool, components: r.components ?? [], error: null })
      })
      .catch((e) => {
        if (live) setLib({ tool, components: [], error: clean(e.message) })
      })
    return () => {
      live = false
    }
  }, [tool])

  const shownComponents = useMemo(() => {
    const q = query.trim().toLowerCase()
    // Internal components, such as the GDS import's ImportedPolygons, are not offered.
    return (lib.components ?? []).filter((c) => !c.internal && matchesQuery(c, q))
  }, [lib.components, query])
  const component = (lib.components ?? []).find((c) => c.name === picked)

  async function start() {
    setBusy(true)
    setError(null)
    try {
      // The fields keep what was typed; the values are read here.
      const given = {}
      const notNumbers = []
      for (const p of component?.params ?? []) {
        const v = values[p.name]
        if (v === null || v === undefined || v === '') continue
        const value = p.type === 'pair' ? v.map((part, k) => (typeof part !== 'string' ? part : part.trim() === '' ? p.default?.[k] : Number(part))) : typeof v === 'string' ? parsed(p, v) : v
        if (value === null) continue
        const numeric = p.type === 'pair' ? value : p.type === 'number' || p.type === 'integer' ? [value] : []
        if (numeric.some((n) => !Number.isFinite(n))) notNumbers.push(p.name)
        else given[p.name] = value
      }
      if (notNumbers.length) {
        setError(`${notNumbers.join(', ')} must be a number.`)
        return
      }
      const r = await api.sketch.fromLibrary(tool, picked, given)
      onStart(r.definition, r.warnings ?? [], { tool, component: picked })
    } catch (e) {
      setError(clean(e.message))
    } finally {
      setBusy(false)
    }
  }

  const pick = (name) => {
    setPicked(name)
    setValues({})
  }

  return (
    <div className="layout-docs builder-from-library" role="dialog" aria-label="Start from a library component">
      <div className="bfl-head">
        <strong>Start from a library component</strong>
        <label>
          Library
          <select className="sim-input" aria-label="Library" value={tool} onChange={(e) => setTool(e.target.value)}>
            {TARGETS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <input className="sim-input" aria-label="Search the library" placeholder="Search…" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <p className="muted">
        The new component starts as what this one draws - its shapes and its pins - made for the same tool (change it with Code for). Its size parameters come
        along as the new component&apos;s parameters, with the drawing tied to them; rename, change, add or remove them in the builder.
      </p>
      {lib.error && <p className="lp-error">{lib.error}</p>}
      {!lib.components && !lib.error && (
        <p className="muted">
          <Loader2 size={13} className="spin" aria-hidden="true" /> Reading the library…
        </p>
      )}
      <div className="bfl-body">
        <ul className="bfl-list" aria-label="Components">
          {shownComponents.map((c) => (
            <li key={c.name}>
              <button
                type="button"
                className={`btn btn-small${picked === c.name ? ' btn-primary' : ''}`}
                aria-pressed={picked === c.name}
                onClick={() => pick(c.name)}
                title={c.doc || undefined}
              >
                {c.name}
              </button>{' '}
              <span className="muted">{c.category}</span>
            </li>
          ))}
          {lib.components && shownComponents.length === 0 && <li className="muted">Nothing matches.</li>}
        </ul>
        {component && (
          <div className="bfl-params" role="group" aria-label={`Parameters of ${component.name}`}>
            <strong>{component.name}</strong>
            {component.doc && <p className="muted">{component.doc}</p>}
            {component.params.length === 0 && <p className="muted">No parameters to set.</p>}
            {component.params.map((p) => (
              <ParamField key={p.name} p={p} value={values[p.name]} onChange={(v) => setValues((cur) => ({ ...cur, [p.name]: v }))} />
            ))}
          </div>
        )}
      </div>
      {error && <p className="lp-error" role="alert">{error}</p>}
      <div className="bfl-actions">
        <button type="button" className="btn btn-primary btn-small" onClick={start} disabled={!picked || busy}>
          {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : null} Start from {picked ?? 'it'}
        </button>
        <button type="button" className="btn btn-small" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  )
}
