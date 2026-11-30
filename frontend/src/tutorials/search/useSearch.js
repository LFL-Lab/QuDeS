import { useCallback, useEffect, useMemo, useState } from 'react'
import { loadEmbedder } from './embed.js'
import { buildIndex, search } from './engine.js'

/**
 * Search over the tutorial catalog.
 *
 * It starts immediately with the keyword and concept layers, and upgrades to full "understands what you mean" search
 * as soon as the offline language model has loaded.
 *
 * @param {object} registry The catalog from buildRegistry().
 * @param {object} [options]
 * @param {boolean} [options.enabled=true] False postpones loading the language model.
 * @returns {{smart: boolean, loading: boolean, run: function(string, object=): Array}} `smart` tells whether the
 *   language model is in use, and `loading` whether it is still being loaded. `run(query, options)` searches.
 */
export function useTutorialSearch(registry, { enabled = true } = {}) {
  const [embedder, setEmbedder] = useState(null)
  const [tried, setTried] = useState(false)

  useEffect(() => {
    if (!enabled || tried) return undefined
    let alive = true
    loadEmbedder().then((loadedEmbedder) => {
      if (!alive) return
      setEmbedder(loadedEmbedder)
      setTried(true)
    })
    return () => {
      alive = false
    }
  }, [enabled, tried])

  const index = useMemo(() => buildIndex(registry, embedder), [registry, embedder])
  const run = useCallback((query, options) => search(index, query, options), [index])
  return { smart: !!embedder, loading: enabled && !tried, run }
}
