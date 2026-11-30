// Tiny inline markup for tutorial text. No HTML is ever injected.
//   **bold**   `code`   [[Ctrl+Z]] keyboard key   $E_J/E_C$ math (LaTeX, rendered by KaTeX; a `$` followed by a space
//   or closed by a `$` before a digit is a dollar amount, not math)
//   [label](tutorial:some-id) link to another tutorial
//
// Math is for prose only (text, detail, tip, fix, overview). UI labels stay plain, because they are matched against
// what the app really shows. The renderer, format.jsx, shows tutorial links as buttons when it is given an
// `onOpenTutorial(id)` handler, and as plain text otherwise.
const TOKEN = /(\*\*[^*]+\*\*|`[^`]+`|\$[^$\s][^$\n]*\$(?!\d)|\[\[[^\]]+\]\]|\[[^\]]+\]\(tutorial:[a-z0-9-]+\))/g

/**
 * Splits tutorial text into its inline parts.
 *
 * @param {*} text The text with inline markup. A null or undefined value counts as empty.
 * @returns {Array<{type: 'bold'|'code'|'math'|'kbd'|'link'|'text', text: string, id?: string}>} The parts in
 *   order. A link part also has the id of the tutorial it points to.
 */
export function parseInline(text) {
  return String(text ?? '')
    .split(TOKEN)
    .map((part, index) => {
      // The split keeps the matched tokens at the odd positions; text at the even ones is never a token.
      if (index % 2 === 0) return { type: 'text', text: part }
      if (part.startsWith('**')) return { type: 'bold', text: part.slice(2, -2) }
      if (part.startsWith('`')) return { type: 'code', text: part.slice(1, -1) }
      if (part.startsWith('$')) return { type: 'math', text: part.slice(1, -1) }
      if (part.startsWith('[[')) return { type: 'kbd', text: part.slice(2, -2) }
      const link = /^\[([^\]]+)\]\(tutorial:([a-z0-9-]+)\)$/.exec(part)
      return { type: 'link', text: link[1], id: link[2] }
    })
    .filter((part) => part.text !== '')
}

/**
 * The text without markup characters, for search indexing and aria labels.
 *
 * @param {*} text The text with inline markup.
 * @returns {string} The plain text.
 */
export function stripInline(text) {
  return parseInline(text)
    .map((part) => part.text)
    .join('')
}
