// The Design tab's history of steps, each revertable on its own.
//
// `diffDocs` records what one step changed in the document, `describeStep` says it in a few words, and `revertStep`
// takes it back out of the document as it is now, without undoing the steps after it.
//
// The document's lists (instances, connections, terminations, chips, bumps and hardstops, flux holes, merged underbump
// groups and so on) are matched by id. An item's own fields are compared one by one, and so are the keys of an object
// field such as an instance's params. Everything else (the chip size, the tool, the etch bias, the underbump sizes...)
// is a field of the document.

// The document's id-keyed lists, with what one item is called in a description.
const LISTS = {
  instances: 'component',
  connections: 'connection',
  terminations: 'open end',
  stack: 'chip',
  fixtures: 'bump / hardstop',
  flux_holes: 'flux hole',
  bump_groups: 'merged underbump',
  opposite_cutouts: 'cut-out opposite',
  ground_fillets: 'ground fillet',
  ground_patches: 'ground patch',
  gds_layers: 'GDS layer',
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// A missing value and null are the same, since a step kept in storage as JSON has null where it had none. The identity
// check comes first because an untouched item is the same object and needs no stringify.
const same = (a, b) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

const unionOfKeys = (a, b) => new Set([...Object.keys(a), ...Object.keys(b)])

// The fields of an item that differ, as [path, before, after]. A path is [field], or [field, key] for an object field.
function fieldChanges(a, b) {
  const changes = []
  for (const field of unionOfKeys(a ?? {}, b ?? {})) {
    if (same(a?.[field], b?.[field])) continue
    if (isObject(a?.[field]) && isObject(b?.[field])) {
      for (const key of unionOfKeys(a[field], b[field])) {
        if (!same(a[field][key], b[field][key])) changes.push([[field, key], a[field][key], b[field][key]])
      }
    } else {
      changes.push([[field], a?.[field], b?.[field]])
    }
  }
  return changes
}

/**
 * What changed from one document to the next.
 *
 * @param {object} before The document before the step.
 * @param {object} after The document after the step.
 * @returns {object|null} { lists, fields }, or null when nothing changed. `lists` holds only the lists that changed, as
 *   { [key]: { added: [item], removed: [{ item, index }], changed: [{ id, fields: [[path, before, after]]}] } }.
 *   `fields` is [[path, before, after]] for the document's own fields.
 */
export function diffDocs(before, after) {
  const lists = {}
  for (const key of Object.keys(LISTS)) {
    const listBefore = before?.[key] ?? []
    const listAfter = after?.[key] ?? []
    if (same(listBefore, listAfter)) continue
    const beforeById = new Map(listBefore.map((item) => [item.id, item]))
    const afterById = new Map(listAfter.map((item) => [item.id, item]))
    const added = listAfter.filter((item) => !beforeById.has(item.id))
    const removed = listBefore.map((item, index) => ({ item, index })).filter(({ item }) => !afterById.has(item.id))
    const changed = []
    for (const item of listAfter) {
      const old = beforeById.get(item.id)
      if (old && !same(old, item)) changed.push({ id: item.id, fields: fieldChanges(old, item) })
    }
    if (added.length || removed.length || changed.length) lists[key] = { added, removed, changed }
  }
  const documentFields = (doc) => Object.fromEntries(Object.entries(doc ?? {}).filter(([key]) => !(key in LISTS)))
  const fields = fieldChanges(documentFields(before), documentFields(after))
  if (!Object.keys(lists).length && !fields.length) return null
  return { lists, fields }
}

// The ids of some list items, with "and N more" past three.
const names = (items) => {
  const ids = items.map((x) => x.id ?? x.item?.id)
  if (ids.length > 3) return `${ids.slice(0, 3).join(', ')} and ${ids.length - 3} more`
  return ids.join(', ')
}

const MOVE_FIELDS = new Set(['x', 'y', 'rotation', 'mirror', 'dx', 'dy'])
const FIELD_LABELS = { chip: 'chip size', etch_bias: 'etch bias', bump_pads: 'underbump size', tool: 'tool', name: 'name', foundry: 'foundry', gds_grid_um: 'GDS grid' }

const plural = (count) => (count > 1 ? 's' : '')

/**
 * A step in a few words, such as "Deleted Q1", "Moved B3, B4" or "Q1: pad_gap".
 *
 * @param {object|null} diff The step from `diffDocs`.
 * @returns {string} The description, or 'No change'.
 */
export function describeStep(diff) {
  if (!diff) return 'No change'
  const parts = []
  for (const [key, listDiff] of Object.entries(diff.lists)) {
    const what = LISTS[key]
    if (listDiff.added.length) parts.push(`Added ${what}${plural(listDiff.added.length)} ${names(listDiff.added)}`)
    if (listDiff.removed.length) parts.push(`Deleted ${what}${plural(listDiff.removed.length)} ${names(listDiff.removed)}`)
    if (listDiff.changed.length) {
      const moved = listDiff.changed.filter((change) => change.fields.every(([path]) => MOVE_FIELDS.has(path[0])))
      const edited = listDiff.changed.filter((change) => !moved.includes(change))
      if (moved.length) parts.push(`Moved ${names(moved)}`)
      for (const change of edited.slice(0, 2)) {
        const fieldNames = [...new Set(change.fields.map(([path]) => path.at(-1)))]
        parts.push(`${change.id}: ${fieldNames.join(', ')}`)
      }
      if (edited.length > 2) parts.push(`${edited.length - 2} more edited`)
    }
  }
  if (diff.fields.length) {
    const labels = [...new Set(diff.fields.map(([path]) => FIELD_LABELS[path[0]] ?? path[0]))]
    parts.push(`Changed ${labels.join(', ')}`)
  }
  return parts.join('; ')
}

const getPath = (obj, path) => path.reduce((o, k) => (o == null ? undefined : o[k]), obj)

function setPath(obj, path, value) {
  const [key, ...rest] = path
  const next = { ...(obj ?? {}) }
  if (rest.length) next[key] = setPath(next[key], rest, value)
  // None, which is null once kept as JSON, removes the key.
  else if (value === undefined || value === null) delete next[key]
  else next[key] = value
  return next
}

// What a list item is called in a note.
const label = (key, id) => `${LISTS[key]} ${id}`

/**
 * Takes one step back out of the document as it is now, keeping the steps after it.
 *
 * What the step added goes, what it deleted comes back where it was, and what it changed goes back to its old value.
 * Each happens only where nothing since has changed it again; those are left as they are and listed in `skipped`.
 * Connections and open ends left without their component go too, and merged underbump groups lose bumps that are
 * gone.
 *
 * @param {object} doc The document now.
 * @param {object|null} diff The step from `diffDocs`.
 * @returns {{doc: object, skipped: string[]}} The new document and a note for each part that could not be reverted.
 */
export function revertStep(doc, diff) {
  const skipped = []
  if (!diff) return { doc, skipped }
  let next = { ...doc }
  for (const [key, listDiff] of Object.entries(diff.lists)) {
    next = { ...next, [key]: revertList(next[key] ?? [], key, listDiff, skipped) }
  }
  for (const [path, before, after] of diff.fields) {
    if (same(getPath(next, path), after)) next = setPath(next, path, before)
    else skipped.push(`${FIELD_LABELS[path[0]] ?? path.join('.')} has changed since`)
  }
  dropDanglingReferences(next)
  for (const key of Object.keys(LISTS)) {
    if (key in next && !(key in doc) && !next[key].length) delete next[key]
  }
  return { doc: next, skipped }
}

/** One list with a step's changes to it taken back out. Notes for what could not be reverted go into `skipped`. */
function revertList(current, key, listDiff, skipped) {
  const addedIds = new Set(listDiff.added.map((item) => item.id))
  const list = current.filter((item) => !addedIds.has(item.id))

  // Changed items go back field by field, where each field is still what the step made it.
  for (const change of listDiff.changed) {
    const index = list.findIndex((item) => item.id === change.id)
    if (index < 0) {
      skipped.push(`${label(key, change.id)} is gone`)
      continue
    }
    let item = list[index]
    for (const [path, before, after] of change.fields) {
      if (same(getPath(item, path), after)) item = setPath(item, path, before)
      else skipped.push(`${label(key, change.id)}: ${path.join('.')} has changed since`)
    }
    list[index] = item
  }

  // Deleted items come back where they were.
  for (const { item, index } of [...listDiff.removed].sort((p, q) => p.index - q.index)) {
    if (list.some((other) => other.id === item.id)) {
      skipped.push(`${label(key, item.id)}: the name is taken now`)
      continue
    }
    list.splice(Math.min(index, list.length), 0, item)
  }
  return list
}

/** Removes, in place, connections, open ends and merged-group members that point at something gone. */
function dropDanglingReferences(doc) {
  const instanceIds = new Set((doc.instances ?? []).map((instance) => instance.id))
  if (doc.connections) {
    doc.connections = doc.connections.filter((c) => instanceIds.has(c.a?.instance) && instanceIds.has(c.b?.instance))
  }
  if (doc.terminations) doc.terminations = doc.terminations.filter((t) => instanceIds.has(t.instance))
  if (doc.bump_groups) {
    const bumpIds = new Set((doc.fixtures ?? []).filter((f) => f.kind === 'bump').map((f) => f.id))
    doc.bump_groups = doc.bump_groups
      .map((group) => ({ ...group, members: group.members.filter((m) => bumpIds.has(m)) }))
      .filter((group) => group.members.length > 1)
  }
}

/**
 * The step the other way round, taking the document from `after` back to `before`, so `revertStep` with it redoes.
 *
 * @param {object|null} diff The step from `diffDocs`.
 * @returns {object|null} The inverted step.
 */
export function invertDiff(diff) {
  if (!diff) return diff
  const swap = ([path, before, after]) => [path, after, before]
  const lists = {}
  for (const [key, listDiff] of Object.entries(diff.lists)) {
    lists[key] = {
      added: listDiff.removed.map((removed) => removed.item),
      removed: listDiff.added.map((item) => ({ item, index: Number.MAX_SAFE_INTEGER })),
      changed: listDiff.changed.map((change) => ({ id: change.id, fields: change.fields.map(swap) })),
    }
  }
  return { lists, fields: diff.fields.map(swap) }
}

// The History keeps its steps in the browser with the design, so they survive a refresh. It keeps what each step
// changed, done and undone, not copies of the design. The designs to undo and redo to are rebuilt from them with
// `rebuildHistory`.
export const MAX_STEPS = 100

/**
 * A short fingerprint of a document, so a stored history is only used for the design it was kept with.
 *
 * @param {object} doc The document.
 * @returns {string} '<JSON length>:<32-bit hash>'.
 */
export function docPrint(doc) {
  const text = JSON.stringify(doc)
  let hash = 0
  for (let i = 0; i < text.length; i += 1) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
  return `${text.length}:${hash}`
}

/**
 * The undo and redo stacks for a document, rebuilt from its kept steps.
 *
 * @param {object} doc The document now.
 * @param {{diff: object}[]} steps The done steps, oldest first.
 * @param {{diff: object}[]} undone The undone steps, next to redo first.
 * @returns {{past: object[], future: object[]}} `past` (oldest first) by taking each done step back out in turn, and
 *   `future` (next first) by putting each undone step back in.
 */
export function rebuildHistory(doc, steps, undone) {
  const past = []
  let state = doc
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    state = revertStep(state, steps[i].diff).doc
    past.unshift(state)
  }
  const future = []
  state = doc
  for (const step of undone) {
    state = revertStep(state, invertDiff(step.diff)).doc
    future.push(state)
  }
  return { past, future }
}
