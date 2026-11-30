/**
 * A DRC result as a KLayout marker database (.lyrdb).
 *
 * Open the file in KLayout (Tools > Marker Browser) on the same GDS to jump to each violation. KLayout treats "." in a
 * category name as a hierarchy separator, so rule ids such as "MET.W.1" become "MET_W_1"; the full rule id stays in
 * the description. Coordinates are written in um, in the frame of the GDS that was checked. A result with an `offset`
 * (for example a design shifted to center its chip) is moved back.
 */

// Decimal places of the um coordinates written.
const COORD_DECIMALS = 4

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * Returns the KLayout category name of a rule id: dots become underscores.
 *
 * @param {string} ruleId A rule id such as "MET.W.1".
 * @returns {string}
 */
export const categoryOf = (ruleId) => String(ruleId).replace(/\./g, '_')

const classesOf = (m) => String(m.class || '').split(',').filter(Boolean)

/** Whether a marker's rule belongs to one of `classes`. A rule without a class counts as M, a requirement. */
function inClasses(marker, classes) {
  const own = classesOf(marker)
  const markerClasses = own.length ? own : ['M']
  return markerClasses.some((c) => classes.includes(c))
}

/** The corners of a box [x0, y0, x1, y1] as a polygon. */
function boxCorners([x0, y0, x1, y1]) {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

/**
 * Writes a DRC result as a KLayout marker database.
 *
 * @param {object} result The DRC result: markers, deck, and optional scale and offset. Markers are in um times scale
 *   (1e-3 for a design in mm).
 * @param {object} [options]
 * @param {string} [options.cell] The cell the markers belong to.
 * @param {string[]|null} [options.classes] Keep only markers of these rule classes, the letters the rule deck gives
 *   them (for example ['M'] for the requirements). null keeps every marker.
 * @returns {string} The XML text.
 */
export function lyrdbOf(result, { cell = 'TOP', classes = null } = {}) {
  const scale = result?.scale || 1
  const [offsetX, offsetY] = result?.offset ?? [0, 0]
  const um = (v, axis) => Number(((v - (axis ? offsetY : offsetX)) / scale).toFixed(COORD_DECIMALS))
  const point = ([x, y]) => `${um(x, 0)},${um(y, 1)}`
  const markers = (result?.markers ?? []).filter((m) => !classes || inClasses(m, classes))
  const rules = [...new Map(markers.map((m) => [m.rule, m])).values()]

  const valueOf = (m) => {
    if (m.edges?.length === 2) {
      const edges = m.edges.map(([a, b]) => `(${point(a)};${point(b)})`)
      return `edge-pair: ${edges[0]}/${edges[1]}`
    }
    const corners = m.poly?.length ? m.poly : boxCorners(m.bbox)
    return `polygon: (${corners.map(point).join(';')})`
  }
  const categoryXml = (m) => {
    const description = m.name ? `${m.rule}: ${m.name}` : m.rule
    return `    <category><name>${esc(categoryOf(m.rule))}</name><description>${esc(description)}</description><categories/></category>`
  }
  const itemXml = (m) => `    <item><tags/><category>${esc(categoryOf(m.rule))}</category><cell>${esc(cell)}</cell>` +
    `<visited>false</visited><multiplicity>1</multiplicity><image/><values><value>${esc(valueOf(m))}</value></values></item>`

  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<report-database>',
    `  <description>${esc(result?.deck || 'DRC')} violations</description>`,
    '  <original-file/>',
    '  <generator/>',
    `  <top-cell>${esc(cell)}</top-cell>`,
    '  <tags/>',
    '  <categories>',
    ...rules.map(categoryXml),
    '  </categories>',
    '  <cells>',
    `    <cell><name>${esc(cell)}</name><variant/><references/></cell>`,
    '  </cells>',
    '  <items>',
    ...markers.map(itemXml),
    '  </items>',
    '</report-database>',
    '',
  ]
  return lines.join('\n')
}

/**
 * Makes the browser download `text` as an XML file.
 *
 * @param {string} filename The suggested file name.
 * @param {string} text The file's content.
 */
export function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/xml' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
