import { Fragment } from 'react'
import { Tex } from '../tutorials/format.jsx'

/**
 * Renders the inline nodes of markdown.js (bold, italic, code, math, links, text) as React elements.
 *
 * @param {object} props
 * @param {Array<object>} props.nodes Inline nodes as parseInline() returns them.
 * @param {function(string): void} [props.onOpenDoc] Follows [text](knowledge:id) links, called with the doc id.
 */
export function Inline({ nodes, onOpenDoc }) {
  return nodes.map((node, index) => {
    if (node.type === 'bold') {
      return (
        <strong key={index}>
          <Inline nodes={node.children} onOpenDoc={onOpenDoc} />
        </strong>
      )
    }
    if (node.type === 'italic') {
      return (
        <em key={index}>
          <Inline nodes={node.children} onOpenDoc={onOpenDoc} />
        </em>
      )
    }
    if (node.type === 'code') return <code key={index}>{node.text}</code>
    if (node.type === 'math') return <Tex key={index} tex={node.text} />
    if (node.type === 'link') return <LinkNode key={index} node={node} onOpenDoc={onOpenDoc} />
    return <Fragment key={index}>{node.text}</Fragment>
  })
}

// The outside links a doc may open: web pages and mail addresses. Any other scheme (javascript:, data:, file:)
// is shown as plain text, so a doc can never run code through a link.
const SAFE_OUTSIDE_LINK = /^(https?:|mailto:)/i

// A link node: to another doc, to a heading on this page, or to an outside page in a new tab.
function LinkNode({ node, onOpenDoc }) {
  const inner = <Inline nodes={node.children} onOpenDoc={onOpenDoc} />
  if (node.href.startsWith('knowledge:')) {
    const docId = node.href.slice('knowledge:'.length)
    const open = (event) => {
      event.preventDefault()
      onOpenDoc?.(docId)
    }
    return (
      <a href={`/knowledge/${docId}`} onClick={open}>
        {inner}
      </a>
    )
  }
  if (node.href.startsWith('#')) {
    const scrollToHeading = (event) => {
      event.preventDefault()
      document.getElementById(node.href.slice(1))?.scrollIntoView({ behavior: 'smooth' })
    }
    return (
      <a href={node.href} onClick={scrollToHeading}>
        {inner}
      </a>
    )
  }
  if (!SAFE_OUTSIDE_LINK.test(node.href)) return <span>{inner}</span>
  return (
    <a href={node.href} target="_blank" rel="noopener noreferrer">
      {inner}
    </a>
  )
}

/**
 * Renders the block tree of markdown.js as React elements.
 *
 * @param {object} props
 * @param {Array<object>} props.blocks Blocks as parseBlocks() returns them.
 * @param {function(string): void} [props.onOpenDoc] Follows [text](knowledge:id) links, called with the doc id.
 */
export default function Markdown({ blocks, onOpenDoc }) {
  return blocks.map((block, index) => {
    switch (block.type) {
      case 'heading': {
        const Heading = `h${Math.min(block.level + 1, 5)}` // the doc's title is the page's h2
        return (
          <Heading key={index} id={block.id}>
            <Inline nodes={block.children} onOpenDoc={onOpenDoc} />
          </Heading>
        )
      }
      case 'paragraph':
        return (
          <p key={index}>
            <Inline nodes={block.children} onOpenDoc={onOpenDoc} />
          </p>
        )
      case 'list': {
        const List = block.ordered ? 'ol' : 'ul'
        return (
          <List key={index} start={block.ordered && block.start !== 1 ? block.start : undefined}>
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex}>
                <Inline nodes={item} onOpenDoc={onOpenDoc} />
              </li>
            ))}
          </List>
        )
      }
      case 'table':
        return (
          <div key={index} className="kn-table-wrap">
            <table className="kn-table">
              <thead>
                <tr>
                  {block.head.map((cell, column) => (
                    <th key={column} style={block.align[column] ? { textAlign: block.align[column] } : undefined}>
                      <Inline nodes={cell} onOpenDoc={onOpenDoc} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, column) => (
                      <td key={column} style={block.align[column] ? { textAlign: block.align[column] } : undefined}>
                        <Inline nodes={cell} onOpenDoc={onOpenDoc} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      case 'code':
        return (
          <pre key={index} className="kn-code">
            <code>{block.text}</code>
          </pre>
        )
      case 'math':
        return <Tex key={index} tex={block.text} display />
      case 'quote':
        return (
          <aside key={index} className={'kn-callout' + (block.kind ? ` kn-callout-${block.kind}` : '')}>
            {block.title && <div className="kn-callout-title">{block.title}</div>}
            <Markdown blocks={block.children} onOpenDoc={onOpenDoc} />
          </aside>
        )
      case 'rule':
        return <hr key={index} />
      default:
        return null
    }
  })
}
