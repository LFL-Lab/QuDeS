// Records of the changes the assistant made to the user's work in this tab, such as the Design tab's design or a
// design script's Simulate settings.
//
// A record is plain data: the browser-storage key the work lives under and what that key held just before and just
// after the change. Plain data lets the panel's "Changes by Claude" list, with its Undo, survive a reload of the page,
// and lets an Undo tell whether the work was changed again since.

import { wsStorage } from '../workspace/workspace.js'

/**
 * What a storage key holds right now.
 *
 * @param {string} key Workspace storage key.
 * @returns {string|null} The stored text, or null when the key is empty.
 */
export const snapshot = (key) => wsStorage.getItem(key)

/**
 * The record of a change just made under `key`.
 *
 * @param {string} summary What the change did, as the assistant described it.
 * @param {string} key Workspace storage key that was changed.
 * @param {string|null} before What the key held before the change.
 * @returns {{summary: string, key: string, before: string|null, after: string|null}}
 */
export function editRecord(summary, key, before) {
  return { summary, key, before, after: wsStorage.getItem(key) }
}

/**
 * Whether the key no longer holds what the change left there.
 *
 * @param {{key: string, after: string|null}} edit A record from editRecord.
 * @returns {boolean}
 */
export const changedSince = (edit) => wsStorage.getItem(edit.key) !== edit.after

/**
 * Put back what the key held before the change, and tell the open page (Design, Simulate) to show it.
 *
 * @param {{key: string, before: string|null|undefined}} edit A record from editRecord.
 */
export function restoreEdit(edit) {
  if (edit.before === null || edit.before === undefined) wsStorage.removeItem(edit.key)
  else wsStorage.setItem(edit.key, edit.before)
  window.dispatchEvent(new CustomEvent('qudes:storage', { detail: { key: edit.key, value: edit.before ?? null } }))
}
