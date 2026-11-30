import { parseDoc, plainText } from './markdown.js'

// The knowledge docs say how the solvers and models of the app work, why, how far to trust them, and the papers behind
// them. The Tutorials teach the app's screens, and these explain what is behind them.
//
// There is one Markdown file per doc in ./content. Its front matter gives id, title, section, order and summary, and
// optionally module (the app page it documents), code (comma-separated source paths) and status. Sections are listed
// in the order of SECTIONS.

/** The sections, in display order. Docs whose section is not listed here get a section of their own at the end. */
export const SECTIONS = [
  { id: 'quantization', title: 'Quantization', summary: "A finished simulation's capacitance matrix, eigenmodes or driven response -> qubit parameters" },
  { id: 'capacitance', title: 'Capacitance (QCap)', summary: 'Picked components of a design -> their Maxwell capacitance matrix from the SQuADDS QCap network, and its Q3D dataset' },
  { id: 'surface-loss', title: 'Surface loss', summary: 'Geometry -> surface fields -> MA / MS / SA participation -> Q and T1 bound' },
  { id: 'resonators', title: 'Resonators', summary: 'Resonator frequencies from published transmission-line models' },
  { id: 'palace', title: 'Palace (full-wave FEM)', summary: 'How a Palace run is set up, meshed, solved and read back in the app - electrostatic, eigenmode, driven and mode analysis' },
  { id: 'foundations', title: 'Shared foundations', summary: 'How the fast modules fit together and where they sit before a full 3D solve' },
]

/**
 * Builds the knowledge docs from their Markdown files.
 *
 * @param {Object<string, string>} files Markdown source by file path.
 * @returns {{sections: Array<object>, docs: Array<object>, byId: Object<string, object>}} The sections with their
 *   docs, all docs in section order, and the docs by id.
 * @throws {Error} When two docs have the same id.
 */
export function buildKnowledge(files) {
  const docs = Object.entries(files).map(([path, src]) => {
    const { meta, blocks, toc } = parseDoc(src)
    const id = meta.id || path.split('/').pop().replace(/\.md$/, '')
    return {
      id,
      title: meta.title || id,
      section: meta.section || 'other',
      order: Number(meta.order) || 99,
      summary: meta.summary || '',
      module: meta.module || null,
      code: meta.code ? meta.code.split(',').map((part) => part.trim()).filter(Boolean) : [],
      status: meta.status || null,
      blocks,
      toc,
      text: `${meta.title || ''} ${meta.summary || ''} ${plainText(blocks)}`.toLowerCase(),
    }
  })
  const seen = new Set()
  for (const doc of docs) {
    if (seen.has(doc.id)) throw new Error(`knowledge: two docs have the id ${doc.id}`)
    seen.add(doc.id)
  }
  const knownSections = new Set(SECTIONS.map((section) => section.id))
  const extraSections = [...new Set(docs.map((doc) => doc.section))]
    .filter((sectionId) => !knownSections.has(sectionId))
    .map((sectionId) => ({ id: sectionId, title: sectionId, summary: '' }))
  const byOrderThenTitle = (a, b) => a.order - b.order || a.title.localeCompare(b.title)
  const sections = [...SECTIONS, ...extraSections]
    .map((section) => ({
      ...section,
      docs: docs.filter((doc) => doc.section === section.id).sort(byOrderThenTitle),
    }))
    .filter((section) => section.docs.length)
  return {
    sections,
    docs: sections.flatMap((section) => section.docs),
    byId: Object.fromEntries(docs.map((doc) => [doc.id, doc])),
  }
}

/**
 * Finds the docs that match every word of a query.
 *
 * @param {object} knowledge The docs as buildKnowledge() returns them.
 * @param {string} query The search text.
 * @returns {Array<object>} The matching docs, those with a word in the title or summary first. All docs when the
 *   query has no words.
 */
export function searchDocs(knowledge, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return knowledge.docs
  return knowledge.docs
    .filter((doc) => words.every((word) => doc.text.includes(word)))
    .map((doc) => {
      const headline = `${doc.title} ${doc.summary}`.toLowerCase()
      return { doc, score: words.filter((word) => headline.includes(word)).length }
    })
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.doc)
}
