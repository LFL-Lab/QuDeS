// Exporting a drawing on the page (an SVG element such as a plot or the schematic sheet) as a file that stands on its
// own: SVG with every element's look written into it, since the page's stylesheets do not go with the file, or PNG
// drawn from that SVG.
//
// The look is read in the light theme by default, for a figure in a document or slides, whichever theme the page is
// in. The theme is switched for the moment the styles are read and switched back before the page draws again.

const SVG_NS = 'http://www.w3.org/2000/svg'

// The computed style properties written into each exported element.
const PROPS = [
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin',
  'opacity', 'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'visibility', 'display',
]

// Screen-only attributes taken off the exported root.
const SCREEN_ONLY_ATTRIBUTES = ['role', 'aria-label', 'data-testid', 'tabindex']

// Margin (SVG user units) around the circuit in an exported schematic.
const SCHEMATIC_PAD = 24

// Runs fn with the page in `theme` (when given), then puts the page's theme back.
function withTheme(theme, fn) {
  const root = document.documentElement
  const before = root.getAttribute('data-theme')
  if (theme) root.setAttribute('data-theme', theme)
  try {
    return fn()
  } finally {
    if (before === null) root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', before)
  }
}

/**
 * A copy of an SVG element that stands on its own.
 *
 * The copy sits hidden beside the original while it is prepared, so the page's styles still reach it. Then every
 * element's look is written into its style attribute.
 *
 * @param {SVGSVGElement} svg The drawing.
 * @param {object} [options]
 * @param {function(SVGSVGElement): void} [options.prepare] Changes the copy first, e.g. takes out what is only for the
 *   screen (hit areas, a hover mark, the sheet's grid).
 * @param {function(SVGSVGElement): object|null} [options.frame] The part to keep, { x, y, w, h } in the copy's user
 *   units (the viewBox). The whole viewBox when left out or null.
 * @param {string|null} [options.theme='light'] The theme to read the look in, or null for the page's own.
 * @param {boolean} [options.background=true] Whether to paint the background behind the drawing.
 * @returns {{svg: string, width: number, height: number}} The SVG text and its size.
 */
export function standaloneSvg(svg, { prepare, frame, theme = 'light', background = true } = {}) {
  const copy = svg.cloneNode(true)
  prepare?.(copy)
  copy.style.position = 'absolute'
  // Out of sight by position, not visibility: hidden, which its children would inherit and keep in the file.
  copy.style.left = '-100000px'
  copy.style.pointerEvents = 'none'
  svg.parentNode.insertBefore(copy, svg.nextSibling)
  try {
    return withTheme(theme, () => {
      const box = frame?.(copy)
      const elements = [copy, ...copy.querySelectorAll('*')]
      const looks = elements.map((el) => {
        const computed = getComputedStyle(el)
        return PROPS.map((prop) => [prop, computed.getPropertyValue(prop)]).filter(([, value]) => value && value !== 'normal' && value !== 'auto')
      })
      const fill = getComputedStyle(svg).backgroundColor
      const page = getComputedStyle(document.documentElement).getPropertyValue('--color-surface').trim()
      elements.forEach((el, k) => {
        el.removeAttribute('class')
        el.setAttribute('style', looks[k].map(([prop, value]) => `${prop}:${value}`).join(';'))
      })
      copy.removeAttribute('style')
      const viewBox = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number)
      const view = box ?? {
        x: viewBox[0] || 0,
        y: viewBox[1] || 0,
        w: viewBox[2] || svg.clientWidth || 800,
        h: viewBox[3] || svg.clientHeight || 600,
      }
      copy.setAttribute('xmlns', SVG_NS)
      copy.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`)
      copy.setAttribute('width', String(Math.round(view.w)))
      copy.setAttribute('height', String(Math.round(view.h)))
      for (const attribute of SCREEN_ONLY_ATTRIBUTES) copy.removeAttribute(attribute)
      if (background) {
        const rect = document.createElementNS(SVG_NS, 'rect')
        const isTransparent = !fill || fill === 'rgba(0, 0, 0, 0)' || fill === 'transparent'
        const color = isTransparent ? page || '#ffffff' : fill
        const attributes = { x: view.x, y: view.y, width: view.w, height: view.h, fill: color }
        for (const [name, value] of Object.entries(attributes)) rect.setAttribute(name, String(value))
        copy.insertBefore(rect, copy.firstChild)
      }
      return { svg: new XMLSerializer().serializeToString(copy), width: view.w, height: view.h }
    })
  } finally {
    copy.remove()
  }
}

/**
 * Hands a blob to the browser as a downloaded file, by clicking a temporary link.
 *
 * @param {string} name The file name.
 * @param {Blob} blob The contents.
 */
export function downloadBlob(name, blob) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  // Revoke a moment later, so the browser has started reading the blob.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** SVG text as an image/svg+xml blob. */
export const svgBlob = (text) => new Blob([text], { type: 'image/svg+xml' })

/**
 * SVG text drawn as a PNG.
 *
 * @param {{svg: string, width: number, height: number}} drawing From `standaloneSvg`.
 * @param {number} [scale=2] Times the drawing's size; 2 is sharp on a high-density screen and in print.
 * @returns {Promise<Blob>} The PNG.
 */
export function pngBlob({ svg, width, height }, scale = 2) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      const ctx = canvas.getContext('2d')
      ctx.scale(scale, scale)
      ctx.drawImage(img, 0, 0, width, height)
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The image could not be made'))), 'image/png')
    }
    img.onerror = () => reject(new Error('The image could not be drawn'))
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  })
}

/**
 * Saves a drawing as `name`.svg or `name`.png.
 *
 * @param {SVGSVGElement} svgEl The drawing.
 * @param {string} name The file name without extension.
 * @param {'svg'|'png'} format The file format.
 * @param {object} [options={}] `standaloneSvg`'s options.
 * @returns {Promise<object>} The `standaloneSvg` result.
 */
export async function exportDrawing(svgEl, name, format, options = {}) {
  const drawing = standaloneSvg(svgEl, options)
  if (format === 'svg') downloadBlob(`${name}.svg`, svgBlob(drawing.svg))
  else downloadBlob(`${name}.png`, await pngBlob(drawing))
  return drawing
}

/**
 * Saves the schematic sheet (components/SchematicCanvas.jsx) as `name`.png or .svg, in the light theme.
 *
 * Only the circuit is kept, cropped to it with a margin: not the grid, the click areas, a part being placed, the
 * selection box, nor the selected or hovered look.
 *
 * @param {SVGSVGElement} svgEl The sheet.
 * @param {string} name The file name without extension.
 * @param {'svg'|'png'} format The file format.
 * @returns {Promise<object>} The `standaloneSvg` result.
 */
export function exportSchematic(svgEl, name, format) {
  return exportDrawing(svgEl, name, format, {
    prepare: (copy) => {
      copy.querySelectorAll('.sch-bg, .sch-hit, .sch-wire-hit, .sch-term-hit, .sch-ghost, .sch-box, .sch-draft, defs').forEach((el) => el.remove())
      copy
        .querySelectorAll('.selected, .hover, .active, .hot, .error, .placing')
        .forEach((el) => el.classList.remove('selected', 'hover', 'active', 'hot', 'error', 'placing'))
    },
    frame: (copy) => {
      const content = copy.querySelector(':scope > g')
      if (!content?.getBBox) return null
      const bbox = content.getBBox()
      // The frame is in the circuit's own coordinates, so drop the pan and zoom.
      content.removeAttribute('transform')
      if (!(bbox.width > 0 && bbox.height > 0)) return null
      const pad = SCHEMATIC_PAD
      return { x: bbox.x - pad, y: bbox.y - pad, w: bbox.width + 2 * pad, h: bbox.height + 2 * pad }
    },
  })
}

/**
 * A file name stem from text: letters, digits, '.', '-' and '_', every other run of characters as '_'.
 *
 * @param {string} text The text.
 * @param {string} [fallback='export'] Used for empty text or an empty result.
 * @returns {string} The stem.
 */
export const fileStem = (text, fallback = 'export') => {
  const stem = String(text || fallback).trim().replace(/[^\w.-]+/g, '_')
  if (!stem) return fallback
  return stem
}
