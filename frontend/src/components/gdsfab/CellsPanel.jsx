import { useState } from 'react'
import { Boxes, Plus, Trash2 } from 'lucide-react'

/**
 * The cell hierarchy as a tree, with add, rename and delete.
 *
 * Top cells come first, and each cell appears once under every parent that places it, with its instance count.
 * Clicking a cell opens it in the canvas for editing.
 *
 * @param {object} props
 * @param {Array<object>} props.cells Cells with `name`, `top`, `shapes` and `children` (`{ name, count }`).
 * @param {string|null} props.active Name of the cell being edited.
 * @param {(name: string) => void} props.onOpen Opens a cell.
 * @param {(name: string) => void} props.onAdd Adds an empty cell.
 * @param {(from: string, to: string) => void} props.onRename Renames a cell.
 * @param {(name: string) => void} props.onDelete Deletes a cell and its placements.
 * @param {boolean} props.busy True while an edit runs.
 * @returns {JSX.Element} The panel.
 */
export default function CellsPanel({ cells, active, onOpen, onAdd, onRename, onDelete, busy }) {
  const [name, setName] = useState('')
  const [rename, setRename] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const byName = Object.fromEntries(cells.map((c) => [c.name, c]))
  const tops = cells.filter((c) => c.top)

  /** Renders one cell row and its children. A plain function, so a re-render keeps the buttons instead of remounting them. */
  const renderNode = ({ cell, count, depth, trail }) => {
    // GDS forbids reference loops, but a malformed file must never make this recurse forever.
    const kids = trail.includes(cell.name) ? [] : cell.children
    return (
      <li key={cell.name}>
        <button type="button" className={'gf-cell' + (cell.name === active ? ' active' : '')} style={{ paddingLeft: 6 + depth * 14 }}
          aria-current={cell.name === active ? 'true' : undefined} onClick={() => onOpen(cell.name)}>
          <Boxes size={13} /> <span>{cell.name}</span>
          {count > 1 && <span className="muted"> x{count}</span>}
          <span className="muted gf-count">{cell.shapes} shapes</span>
        </button>
        {kids.length > 0 && (
          <ul>
            {kids.map((k) => byName[k.name] && renderNode({ cell: byName[k.name], count: k.count, depth: depth + 1, trail: [...trail, cell.name] }))}
          </ul>
        )}
      </li>
    )
  }

  const submit = (e) => {
    e.preventDefault()
    if (!name.trim()) return
    onAdd(name.trim())
    setName('')
  }
  const submitRename = (e) => {
    e.preventDefault()
    onRename(active, rename.trim())
    setRename(null)
  }
  const deleteActive = () => {
    onDelete(active)
    setConfirm(false)
  }

  return (
    <section className="gf-panel" aria-label="Cells">
      <div className="gf-panel-head"><h3>Cells</h3></div>
      <ul className="gf-tree" data-testid="cell-tree">
        {tops.map((c) => renderNode({ cell: c, count: 1, depth: 0, trail: [] }))}
      </ul>
      <form className="gf-row" onSubmit={submit} aria-label="Add a cell">
        <input className="gf-in" placeholder="New cell name" aria-label="New cell name" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="gf-btn" disabled={busy || !name.trim()}><Plus size={13} /> Add cell</button>
      </form>
      {active && (
        <div className="gf-meta">
          <div className="gf-panel-head"><h4>Cell {active}</h4></div>
          {rename === null ? (
            <div className="gf-row">
              <button type="button" className="gf-btn" onClick={() => setRename(active)} disabled={busy}>Rename</button>
              {confirm ? (
                <>
                  <button type="button" className="gf-btn danger" onClick={deleteActive}>Delete {active} and its placements?</button>
                  <button type="button" className="gf-mini" onClick={() => setConfirm(false)}>No</button>
                </>
              ) : (
                <button type="button" className="gf-btn danger" onClick={() => setConfirm(true)} disabled={busy || cells.length < 2}><Trash2 size={13} /> Delete cell</button>
              )}
            </div>
          ) : (
            <form className="gf-row" onSubmit={submitRename}>
              <input className="gf-in" aria-label="New name for the cell" value={rename} onChange={(e) => setRename(e.target.value)} autoFocus />
              <button type="submit" className="gf-btn primary" disabled={!rename.trim()}>Rename</button>
              <button type="button" className="gf-mini" onClick={() => setRename(null)}>Cancel</button>
            </form>
          )}
        </div>
      )}
    </section>
  )
}
