// A value kept outside React state, for things that change on every mouse move (what is hovered, where the cursor
// is). Only the components that read it re-render, not the page that owns it.
//
//   const store = useMemo(() => createStore(null), [])
//   const hovered = useStoreValue(store)                       // re-renders when it changes
//   const mine = useStoreValue(store, (h) => h === name)       // re-renders only when this comparison changes
import { useSyncExternalStore } from 'react'

/**
 * Creates a store holding one value.
 *
 * @param {*} initial The starting value.
 * @returns {{get: function(): *, set: function(*): void, subscribe: function(function): function}} The store.
 *   `set` notifies subscribers only when the value changes (by Object.is). `subscribe` returns an unsubscribe function.
 */
export function createStore(initial) {
  let value = initial
  const subscribers = new Set()
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(next, value)) return
      value = next
      subscribers.forEach((notify) => notify())
    },
    subscribe: (notify) => {
      subscribers.add(notify)
      return () => subscribers.delete(notify)
    },
  }
}

const same = (v) => v

/**
 * Reads a store in a component, re-rendering when the selected value changes.
 *
 * @param {object} store A store from `createStore`.
 * @param {function(*): *} [select] Picks what the component depends on. Keep its result a primitive or a stable
 *   object, or the component re-renders on every change.
 * @returns {*} The selected value.
 */
export function useStoreValue(store, select = same) {
  return useSyncExternalStore(store.subscribe, () => select(store.get()))
}
