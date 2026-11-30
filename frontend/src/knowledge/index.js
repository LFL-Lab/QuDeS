import { buildKnowledge } from './registry.js'

// Every .md file in ./content is a doc.
const files = import.meta.glob('./content/*.md', { eager: true, query: '?raw', import: 'default' })

/** The knowledge docs, built from the Markdown files, as buildKnowledge() returns them. */
export const knowledge = buildKnowledge(files)
