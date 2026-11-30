/**
 * Returns how the GDS 4 Fab panels list a layer: its "layer/datatype" key, then its name when it has one.
 *
 * @param {{key: string, name?: string}} l The layer.
 * @returns {string}
 */
export const layerLabel = (l) => `${l.key}${l.name ? ` ${l.name}` : ''}`

/**
 * Tells whether a layer is a junction's device layer.
 *
 * A device layer traces the junction's taper, finger and gap on a layer of its own. It is drawn dashed over the
 * junction metal, as the Design tab draws it. A layer is a device layer when its metadata gives it the purpose
 * "device".
 *
 * @param {{purpose?: string}} l The layer.
 * @returns {boolean}
 */
export const isDeviceLayer = (l) => (l.purpose || '').toLowerCase() === 'device'
