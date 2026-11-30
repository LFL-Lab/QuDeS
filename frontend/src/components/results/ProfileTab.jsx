import { useLayoutEffect, useRef } from 'react'
import { nodeProps } from '../../utils/results.js'

// Smallest height of the profile text box, in px.
const MIN_HEIGHT_PX = 160
// Room left under the box when no scrolling ancestor is found, in px.
const WINDOW_MARGIN_PX = 16

/** A property value as text: objects as JSON, everything else with String(). */
const text = (v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v))

/**
 * The profile as text built from the tree, for an export whose text file is missing.
 *
 * Each task is one line, indented by its depth and followed by its properties.
 */
function treeText(nodes, depth = 0) {
  const lines = []
  for (const node of nodes) {
    const props = nodeProps(node).map(([k, v]) => `${k}: ${text(v)}`).join(', ')
    lines.push(`${'  '.repeat(depth)}${node.name}${props ? `  ${props}` : ''}`)
    if (node.children.length) lines.push(treeText(node.children, depth + 1))
  }
  return lines.join('\n')
}

/**
 * The solver profile as AEDT writes it under Solution Data > Profile.
 *
 * It lists every task with its real time, CPU time, memory and information.
 *
 * @param {object} props
 * @param {object} props.data The setup's results, with `profile` holding the `raw` text and the parsed `tree`.
 * @returns {JSX.Element} The tab content.
 */
export default function ProfileTab({ data }) {
  const profile = data.profile
  const box = useRef(null)
  // The text box reaches down to the bottom of the page's scrolling area, less that area's bottom padding, and scrolls
  // inside so the page itself does not scroll. Its height is measured from where it starts, and again on resize.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return undefined
    const fit = () => {
      let area = el.parentElement
      while (area && !/(auto|scroll)/.test(getComputedStyle(area).overflowY)) area = area.parentElement
      const bottom = area
        ? area.getBoundingClientRect().bottom - parseFloat(getComputedStyle(area).paddingBottom || '0')
        : window.innerHeight - WINDOW_MARGIN_PX
      el.style.height = `${Math.max(MIN_HEIGHT_PX, Math.floor(bottom - el.getBoundingClientRect().top))}px`
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [profile])
  if (!profile) return <p className="muted">No solver profile was exported for this setup.</p>
  const raw = (profile.raw || '').trim() ? profile.raw : treeText(profile.tree || [])
  if (!raw.trim()) return <p className="muted">The solver profile could not be read from AEDT.</p>
  return (
    <pre className="results-raw results-profile-text" data-tour="profile-text" ref={box}>
      {raw}
    </pre>
  )
}
