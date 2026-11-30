import { Fragment } from 'react'
import './PathText.css'

/**
 * A file or folder path that wraps at its separators instead of in the middle of a name.
 *
 * Only a single name longer than the line is broken inside, so the start of the path always stays visible.
 *
 * @param {object} props
 * @param {string} props.children The path.
 */
export default function PathText({ children }) {
  const text = String(children ?? '')
  const parts = text.split(/(?<=[\\/])/)
  return (
    <code className="path-text">
      {parts.map((part, i) => (
        <Fragment key={i}>
          {part}
          {i < parts.length - 1 && <wbr />}
        </Fragment>
      ))}
    </code>
  )
}
