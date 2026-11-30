// A small Markdown reader for the knowledge docs (knowledge/content/*.md). No HTML is ever injected. Everything comes
// out as a tree of plain objects that Markdown.jsx turns into React elements.
//
// Blocks:
//   front matter (--- key: value --- at the top), # to #### headings, paragraphs, - and * and 1. lists (one level,
//   continuation lines indented), | tables |, ``` fenced code ```, $$ display math $$ (one line or several),
//   > quotes (a first line "> **Note**" makes a callout), and --- rules.
// Inline:
//   **bold**, *italic*, `code`, $math$, [text](https://...), [text](knowledge:other-id) and [text](#heading-id).

/**
 * Splits the front matter off a Markdown source.
 *
 * @param {string} src The Markdown text.
 * @returns {{meta: Object<string, string>, body: string}} The front matter's key and value pairs, and the rest.
 */
export function parseFrontMatter(src) {
  const text = src.replace(/\r\n?/g, '\n')
  const frontMatter = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!frontMatter) return { meta: {}, body: text }
  const meta = {}
  for (const line of frontMatter[1].split('\n')) {
    const keyValue = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (keyValue) meta[keyValue[1]] = keyValue[2].trim()
  }
  return { meta, body: text.slice(frontMatter[0].length) }
}

/**
 * The anchor of a heading: "Some Title" becomes "some-title".
 *
 * @param {string} text The heading text.
 * @returns {string} The anchor id.
 */
export function slug(text) {
  return text
    .toLowerCase()
    .replace(/\$[^$]*\$/g, '')
    .replace(/[`*_[\]()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

const INLINE = /(\*\*([^*]+)\*\*)|(\*([^*\s][^*]*)\*)|(`([^`]+)`)|(\$([^$\n]+)\$)|(\[([^\]]+)\]\(([^)\s]+)\))/g

/**
 * Parses the inline markup of a line of text.
 *
 * @param {string} text The text.
 * @returns {Array<object>} Nodes of type 'text', 'bold', 'italic', 'code', 'math' or 'link'. Bold, italic and link
 *   nodes have `children`, a link also has `href`, and the others have `text`.
 */
export function parseInline(text) {
  const nodes = []
  let last = 0
  for (const match of text.matchAll(INLINE)) {
    if (match.index > last) nodes.push({ type: 'text', text: text.slice(last, match.index) })
    if (match[1]) nodes.push({ type: 'bold', children: parseInline(match[2]) })
    else if (match[3]) nodes.push({ type: 'italic', children: parseInline(match[4]) })
    else if (match[5]) nodes.push({ type: 'code', text: match[6] })
    else if (match[7]) nodes.push({ type: 'math', text: match[8] })
    else nodes.push({ type: 'link', href: match[11], children: parseInline(match[10]) })
    last = match.index + match[0].length
  }
  if (last < text.length) nodes.push({ type: 'text', text: text.slice(last) })
  return nodes
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

// A table block from its lines: the header row, an optional separator row, then the body rows. A separator cell
// ending in a colon right-aligns its column.
function parseTable(rows) {
  const head = splitRow(rows[0])
  const hasSeparator = /^[\s|:-]+$/.test(rows[1] || '')
  const bodyRows = rows.slice(hasSeparator ? 2 : 1).map(splitRow)
  const align = hasSeparator
    ? splitRow(rows[1]).map((cell) => (cell.endsWith(':') ? 'right' : null))
    : head.map(() => null)
  return {
    type: 'table',
    align,
    head: head.map(parseInline),
    rows: bodyRows.map((row) => head.map((_, column) => parseInline(row[column] ?? ''))),
  }
}

const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/

/**
 * Parses Markdown text into blocks.
 *
 * @param {string} body The Markdown text without front matter.
 * @returns {Array<object>} Blocks of type 'heading', 'code', 'math', 'rule', 'quote', 'table', 'list' or 'paragraph'.
 */
export function parseBlocks(body) {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0
  const isBlank = (line) => !line || !line.trim()
  const startsBlock = (line) =>
    /^#{1,4}\s/.test(line) ||
    /^```/.test(line) ||
    /^\$\$/.test(line.trim()) ||
    /^>/.test(line) ||
    /^\|/.test(line.trim()) ||
    /^---+\s*$/.test(line) ||
    LIST_ITEM.test(line)
  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) {
      i++
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      const text = heading[2].trim()
      blocks.push({ type: 'heading', level: heading[1].length, text, id: slug(text), children: parseInline(text) })
      i++
      continue
    }
    if (/^```/.test(line)) {
      const lang = line.slice(3).trim()
      const code = []
      i++
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++])
      i++
      blocks.push({ type: 'code', lang, text: code.join('\n') })
      continue
    }
    if (/^\$\$/.test(line.trim())) {
      const first = line.trim().slice(2)
      if (first.trim().endsWith('$$') && first.trim().length > 2) {
        blocks.push({ type: 'math', text: first.trim().slice(0, -2).trim() })
        i++
        continue
      }
      const tex = first ? [first] : []
      i++
      while (i < lines.length && !lines[i].trim().endsWith('$$')) tex.push(lines[i++])
      if (i < lines.length) tex.push(lines[i].trim().slice(0, -2))
      i++
      blocks.push({ type: 'math', text: tex.join('\n').trim() })
      continue
    }
    if (/^---+\s*$/.test(line)) {
      blocks.push({ type: 'rule' })
      i++
      continue
    }
    if (/^>/.test(line)) {
      const quoted = []
      while (i < lines.length && /^>/.test(lines[i])) quoted.push(lines[i++].replace(/^>\s?/, ''))
      const callout = /^\*\*(Note|Why|Limit|Caution|Benchmark|To do)\*\*\s*$/i.exec(quoted[0] || '')
      blocks.push({
        type: 'quote',
        kind: callout ? callout[1].toLowerCase().replace(/\s+/g, '-') : null,
        title: callout ? callout[1] : null,
        children: parseBlocks((callout ? quoted.slice(1) : quoted).join('\n')),
      })
      continue
    }
    if (/^\|/.test(line.trim())) {
      const rows = []
      while (i < lines.length && /^\|/.test(lines[i].trim())) rows.push(lines[i++])
      blocks.push(parseTable(rows))
      continue
    }
    const firstItem = LIST_ITEM.exec(line)
    if (firstItem) {
      const ordered = /\d/.test(firstItem[2])
      const start = ordered ? parseInt(firstItem[2], 10) : 1 // a list broken by an equation goes on counting
      const items = []
      while (i < lines.length) {
        const item = LIST_ITEM.exec(lines[i])
        if (item && /\d/.test(item[2]) === ordered && item[1].length < 2) {
          items.push([item[3]])
          i++
        } else if (!isBlank(lines[i]) && /^\s+/.test(lines[i]) && items.length) {
          items[items.length - 1].push(lines[i].trim())
          i++
        } else break
      }
      blocks.push({ type: 'list', ordered, start, items: items.map((parts) => parseInline(parts.join(' '))) })
      continue
    }
    const para = []
    while (i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines[i]))) para.push(lines[i++].trim())
    blocks.push({ type: 'paragraph', children: parseInline(para.join(' ')) })
  }
  return blocks
}

/**
 * Parses a whole doc.
 *
 * @param {string} src The Markdown source with its front matter.
 * @returns {{meta: object, blocks: Array<object>, toc: Array<{id: string, text: string}>}} The front matter, the
 *   blocks, and the table of contents made from the ## headings.
 */
export function parseDoc(src) {
  const { meta, body } = parseFrontMatter(src)
  const blocks = parseBlocks(body)
  const toc = blocks
    .filter((block) => block.type === 'heading' && block.level === 2)
    .map((block) => ({ id: block.id, text: block.text }))
  return { meta, blocks, toc }
}

/**
 * The plain text of a doc, for the search.
 *
 * @param {Array<object>} blocks The doc's blocks.
 * @returns {string} The text of headings, paragraphs, lists, tables and quotes, joined by spaces.
 */
export function plainText(blocks) {
  const inline = (nodes) => nodes.map((node) => node.text ?? inline(node.children || [])).join('')
  return blocks
    .map((block) => {
      if (block.type === 'heading' || block.type === 'paragraph') return inline(block.children)
      if (block.type === 'list') return block.items.map(inline).join(' ')
      if (block.type === 'table') return [...block.head, ...block.rows.flat()].map(inline).join(' ')
      if (block.type === 'quote') return plainText(block.children)
      return ''
    })
    .join(' ')
}
