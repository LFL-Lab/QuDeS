/**
 * Whether a viewer tool mode selects individual shapes.
 *
 * The modes are 'component' (select Object), 'metal' and 'gap' (select individual shapes of that kind) and 'measure'.
 *
 * @param {string} mode The tool mode.
 * @returns {boolean} True for 'metal' and 'gap'.
 */
export function isShapeMode(mode) {
  return mode === 'metal' || mode === 'gap'
}
