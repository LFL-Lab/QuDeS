import './OptionsTree.css'

/** Whether an option is a nested Dict of options, drawn as a group. */
function isGroup(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function optionText(v) {
  if (Array.isArray(v)) return JSON.stringify(v)
  return String(v)
}

/**
 * A read-only view of a component's Qiskit Metal options Dict, with nested Dicts as collapsible groups.
 *
 * @param {object} props
 * @param {object|null} props.value The options.
 */
export default function OptionsTree({ value }) {
  const entries = Object.entries(value || {})
  if (entries.length === 0) return <p className="options-empty">No options.</p>
  return (
    <dl className="options-tree">
      {entries.map(([key, v]) =>
        isGroup(v) ? (
          <details key={key} className="options-group">
            <summary>{key}</summary>
            <OptionsTree value={v} />
          </details>
        ) : (
          <div key={key} className="options-row">
            <dt>{key}</dt>
            <dd>{optionText(v)}</dd>
          </div>
        ),
      )}
    </dl>
  )
}
