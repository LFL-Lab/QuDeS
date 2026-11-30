import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api/client.js'
import { stripStatusLoose } from '../api/errors.js'
import { loadGdsSettings, readOpenGdsFab, saveGdsSettings } from '../utils/gdsSource.js'

/**
 * The cell open in GDS 4 Fab as an input of a module, with the role of each of its layers.
 *
 * GDS 4 Fab's open layout and cell are read from where that page keeps them. The layers come from
 * /api/gds-source/layers with the role the Import GDS dialog would give each; the roles the user sets are remembered
 * per file (wsStorage). `ref` is the request body the module sends (`gds`), or null until a layout is ready.
 *
 * @param {boolean} enabled Whether the module is using this source; nothing is read while it is not.
 * @returns {{phase: string, error: string|null, doc: object|null, cell: string|null, table: object|null,
 *   ref: object|null, stripUm: string, stamp: number, setRole: Function, setStripUm: Function, refresh: Function}}
 *   `phase` is 'off', 'loading', 'none' (nothing is open), 'ready' or 'error'. `stamp` changes when the layout is
 *   read again.
 */
export default function useGdsSource(enabled) {
  const [stamp, setStamp] = useState(0)
  const [phase, setPhase] = useState('off')
  const [error, setError] = useState(null)
  const [doc, setDoc] = useState(null)
  const [cell, setCell] = useState(null)
  const [table, setTable] = useState(null)
  const [roles, setRoles] = useState({})
  const [stripUm, setStripUmState] = useState('')

  useEffect(() => {
    if (!enabled) {
      setPhase('off')
      return undefined
    }
    let live = true
    const open = readOpenGdsFab()
    if (!open) {
      setDoc(null)
      setTable(null)
      setPhase('none')
      return undefined
    }
    setPhase('loading')
    setError(null)
    api.gdsfab
      .describe(open.id)
      .then(async (described) => {
        const names = (described.cells ?? []).map((c) => c.name)
        const name = names.includes(open.cell) ? open.cell : described.top_cells?.[0] ?? names[0]
        const saved = loadGdsSettings(described.path)
        const layers = await api.gdsSource.layers({ doc_id: described.id, cell: name, roles: saved.roles })
        if (!live) return
        setDoc(described)
        setCell(name)
        setRoles(saved.roles)
        setStripUmState(saved.strip_um)
        setTable(layers)
        setPhase('ready')
      })
      .catch((e) => {
        if (!live) return
        setDoc(null)
        setTable(null)
        setError(stripStatusLoose(e.message))
        setPhase('error')
      })
    return () => {
      live = false
    }
  }, [enabled, stamp])

  const path = doc?.path ?? null
  const setRole = useCallback((key, role) => {
    setRoles((old) => {
      const next = { ...old, [key]: role }
      saveGdsSettings(path, { roles: next, strip_um: stripUm })
      return next
    })
    setTable((old) => old && { ...old, layers: old.layers.map((l) => (l.key === key ? { ...l, role } : l)) })
  }, [path, stripUm])
  const setStripUm = useCallback((value) => {
    setStripUmState(value)
    saveGdsSettings(path, { roles, strip_um: value })
  }, [path, roles])
  const refresh = useCallback(() => setStamp((s) => s + 1), [])

  const strip = Number(stripUm)
  const ref = useMemo(() => {
    if (phase !== 'ready' || !doc) return null
    return { doc_id: doc.id, cell, roles, strip_um: strip > 0 ? strip : null, path: doc.path ?? null }
  }, [phase, doc, cell, roles, strip])

  return { phase, error, doc, cell, table, ref, stripUm, stamp, setRole, setStripUm, refresh }
}
