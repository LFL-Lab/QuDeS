import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import useUndoable from './useUndoable.js'
import { persistSchematicDoc, loadSchematicDoc, schematicKey, loadSavedJson, persistSavedJson } from '../state/schematicState.js'
import { onStored } from '../workspace/workspace.js'
import { addComponent, addNode, removeItems, renameComponent } from '../utils/schematicDoc.js'

/** An empty selection. */
export const NONE = { components: [], wires: [] }

/**
 * Everything one Schematic engine's page needs to be an editor.
 *
 * That is the document with undo and redo (every engine has its own, and a page that is switched away keeps it),
 * the element library from the engine's backend, the sheet's selection, placing a part, saving and opening the
 * engine's own files, and Ctrl+Z / Ctrl+Y while the page is the one in front. What the document means (analysis,
 * extra setup) stays with the engine's page.
 *
 * @param {object} options
 * @param {'skrf'|'jc'|'scq'} options.engine The Schematic engine.
 * @param {object} options.api The engine's client: catalog, save, documents, openDocument.
 * @param {function(): object} options.emptyDoc Makes a blank document for the engine.
 * @param {function(object): object} options.normalizeDoc Brings a loaded document to the current format.
 * @param {boolean} [options.active=true] Whether the page is in front, so it owns the undo keys.
 * @param {Object<string, function(object): Promise<?object>>} [options.ask] Maps a part type to an async function
 *   that answers the extra parameters the part needs before it can be placed, or null to cancel. An example is a
 *   Touchstone file chosen in a dialog.
 * @param {?{doc: object, n: number}} [options.incoming] A document another engine made for this one. It is opened as
 *   a new, unsaved document each time `n` changes, after asking when the one open has unsaved changes.
 * @returns {object} The document, its undo controls, the catalog, selection, placing state and the file actions.
 */
export default function useSchematicSheet({ engine, api, emptyDoc, normalizeDoc, active = true, ask, incoming = null }) {
  const history = useUndoable(() => loadSchematicDoc(engine))
  const { value: doc, set, commit, undo, redo, reset } = history
  const [catalog, setCatalog] = useState(null)
  const [catalogError, setCatalogError] = useState('')
  const [selection, setSelection] = useState(NONE)
  const [placing, setPlacing] = useState(null)
  const [fitKey, setFitKey] = useState(0)
  const [notice, setNotice] = useState(null) // { kind: 'info' | 'error', text }
  const [docs, setDocs] = useState([])
  // The document as last saved or opened, as JSON, to tell whether closing loses anything. Null means never saved in
  // this session.
  const savedRef = useRef(loadSavedJson(engine))
  const markSaved = (json) => {
    savedRef.current = json
    persistSavedJson(engine, json)
  }
  // A blank sheet has nothing to lose.
  const unsaved = () => {
    const cur = docRef.current
    return Boolean(cur.components?.length || cur.wires?.length) && JSON.stringify(cur) !== savedRef.current
  }

  const loadCatalog = useCallback(() => {
    api
      .catalog()
      .then((c) => {
        setCatalog(c)
        setCatalogError('')
      })
      .catch((e) => setCatalogError(e.message))
  }, [api])
  useEffect(loadCatalog, [loadCatalog])

  const refreshDocs = useCallback(() => {
    api
      .documents()
      .then((r) => setDocs(r.documents))
      .catch(() => setDocs([]))
  }, [api])
  useEffect(refreshDocs, [refreshDocs])

  useEffect(() => persistSchematicDoc(engine, doc), [engine, doc])
  // When a connected browser tab changes this engine's document, show its version. The edit history starts again
  // from it.
  const docRef = useRef(doc)
  useEffect(() => {
    docRef.current = doc
  })
  useEffect(
    () =>
      onStored(schematicKey(engine), () => {
        const next = loadSchematicDoc(engine)
        if (JSON.stringify(next) !== JSON.stringify(docRef.current)) reset(next)
      }),
    [engine, reset],
  )

  const defs = useMemo(() => Object.fromEntries((catalog?.components ?? []).map((c) => [c.type, c])), [catalog])

  const selectedComp = selection.components.length === 1 ? doc.components.find((c) => c.id === selection.components[0]) : null
  const selectedWire = !selection.components.length && selection.wires.length === 1 ? doc.wires.find((w) => w.id === selection.wires[0]) : null

  function startPlacing(def) {
    setNotice(null)
    const need = ask?.[def.type]
    if (!need) {
      setPlacing({ type: def.type })
      return
    }
    need(def)
      .then((params) => params && setPlacing({ type: def.type, params }))
      .catch((e) => setNotice({ kind: 'error', text: e.message }))
  }

  function place(x, y, orient) {
    const def = defs[placing.type]
    const { doc: next, id } = def.type === 'node' ? addNode(doc, def, x, y) : addComponent(doc, def, x, y, placing.params)
    const placed = next.components.map((c) => (c.id === id ? { ...c, rotation: orient.rotation, mirror: orient.mirror } : c))
    set({ ...next, components: placed })
    setSelection({ components: [id], wires: [] })
  }

  // New: a blank sheet, after asking when the one open has unsaved changes. Returns false when the user said no.
  function newSchematic() {
    if (unsaved() && !window.confirm(`Start a new schematic? The changes to ${docRef.current.name || 'this one'} since it was last saved are lost.`)) return false
    startBlank()
    return true
  }

  function startBlank() {
    const blank = emptyDoc()
    markSaved(JSON.stringify(blank))
    reset(blank)
    setSelection(NONE)
    setPlacing(null)
    setNotice(null)
    setFitKey((k) => k + 1)
  }

  async function saveDoc() {
    setNotice(null)
    try {
      const r = await api.save(doc)
      markSaved(JSON.stringify(doc))
      setNotice({ kind: 'info', text: `Saved ${r.path}` })
      refreshDocs()
    } catch (e) {
      setNotice({ kind: 'error', text: e.message })
    }
  }

  async function openDoc(path) {
    if (!path) return false
    if (unsaved() && !window.confirm(`Open another schematic? The changes to ${docRef.current.name || 'this one'} since it was last saved are lost.`)) return false
    setNotice(null)
    try {
      const opened = normalizeDoc(await api.openDocument(path))
      markSaved(JSON.stringify(opened))
      reset(opened)
      setSelection(NONE)
      setPlacing(null)
      setFitKey((k) => k + 1)
      return true
    } catch (e) {
      setNotice({ kind: 'error', text: e.message })
      return false
    }
  }

  useEffect(() => {
    if (!incoming) return
    const cur = docRef.current
    const blank = !(cur.components?.length || cur.wires?.length)
    if (!blank && JSON.stringify(cur) !== savedRef.current && !window.confirm(`Replace ${cur.name || 'this schematic'}? Its changes since it was last saved are lost.`)) return
    let next
    try {
      next = normalizeDoc(incoming.doc)
    } catch (e) {
      setNotice({ kind: 'error', text: e.message })
      return
    }
    markSaved(null)
    reset(next)
    setSelection(NONE)
    setPlacing(null)
    setFitKey((k) => k + 1)
    setNotice({ kind: 'info', text: `Opened ${next.name}, made from the scikit-rf circuit (not saved yet).` })
  }, [incoming?.n]) // eslint-disable-line react-hooks/exhaustive-deps

  // Close: the schematic leaves the editor, which is a blank sheet again. A saved file is not touched. Changes since
  // the last Save or Open are asked about first. Returns false when the user said no.
  function closeSchematic() {
    const blank = !(doc.components?.length || doc.wires?.length)
    const changed = !blank && JSON.stringify(doc) !== savedRef.current
    const name = doc.name || 'this schematic'
    if (changed && !window.confirm(`Close ${name}? Its changes since it was last saved are lost (a saved file is not changed).`)) return false
    startBlank()
    if (!blank) setNotice({ kind: 'info', text: `Closed ${name}.` })
    return true
  }

  function renameSelected(next) {
    const r = renameComponent(doc, selectedComp.id, next)
    if (r.error) return r.error
    set(r.doc)
    setSelection({ components: [next], wires: [] })
    return ''
  }

  function deleteSelection() {
    set(removeItems(doc, selection.components, selection.wires))
    setSelection(NONE)
  }

  // Ctrl+Z and Ctrl+Y (or Ctrl+Shift+Z) outside text fields, only for the page in front.
  useEffect(() => {
    if (!active) return undefined
    function onKey(e) {
      const t = e.target
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return
      if (!(e.ctrlKey || e.metaKey)) return
      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault()
        undo()
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault()
        redo()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, undo, redo])

  return {
    h: history, doc, set, commit, undo, redo, reset,
    catalog, catalogError, loadCatalog, defs,
    selection, setSelection, selectedComp, selectedWire,
    placing, setPlacing, startPlacing, place,
    fitKey, notice, setNotice, docs, refreshDocs,
    newSchematic, closeSchematic, saveDoc, openDoc, renameSelected, deleteSelection,
  }
}
