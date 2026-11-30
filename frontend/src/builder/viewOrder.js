// The order in which the Component Builder canvas draws its shapes. This is a view setting only. Bring to front and
// Send to back change which shape is drawn on top (and picked first), never the definition.

/**
 * Lists the shapes in drawing order, the last one on top.
 *
 * The ids in `order` come first. Shapes that `order` does not list follow in the definition's order, so a newly added
 * shape lands on top.
 *
 * @param {Array<{id: string}>} shapes the definition's shapes
 * @param {string[] | null | undefined} order view-only order of shape ids
 * @returns {Array<{id: string}>} the shapes, bottom first
 */
export function inViewOrder(shapes, order) {
  if (!order?.length) return shapes
  const shapeById = new Map(shapes.map((shape) => [shape.id, shape]))
  const listedIds = order.filter((id) => shapeById.has(id))
  const listed = new Set(listedIds)
  const unlisted = shapes.filter((shape) => !listed.has(shape.id))
  return [...listedIds.map((id) => shapeById.get(id)), ...unlisted]
}

/**
 * Returns the view order with the shapes `ids` moved to the top or the bottom.
 *
 * @param {Array<{id: string}>} shapes the definition's shapes
 * @param {string[] | null | undefined} order the current view order
 * @param {string[]} ids the shapes to move
 * @param {boolean} front true to bring them to the front, false to send them to the back
 * @returns {string[]} the new view order of shape ids
 */
export function restacked(shapes, order, ids, front) {
  const currentIds = inViewOrder(shapes, order).map((shape) => shape.id)
  const moving = currentIds.filter((id) => ids.includes(id))
  const staying = currentIds.filter((id) => !ids.includes(id))
  if (front) return [...staying, ...moving]
  return [...moving, ...staying]
}
