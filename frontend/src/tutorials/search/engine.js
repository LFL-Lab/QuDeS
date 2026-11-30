// Tutorial search: finds the tutorial that answers what the user MEANS, not just the words they typed.
//
// Three signals are combined for every tutorial:
//   meaning   Sentence-embedding similarity (embed.js, offline model) between the query and each "passage" of the
//             tutorial: its title, summary, the problem phrasings people use ("my job is stuck pending"),
//             troubleshooting entries, keywords and step text. "stuck pending forever" lands next to "waiting in the
//             queue" although they share no word.
//   concepts  The domain thesaurus (thesaurus.js). "grayed out", "disabled" and "can't click" are the same concept,
//             and so are "queue", "pending" and "ETA". A query is matched to tutorials that talk about the same
//             concepts.
//   words     BM25 keyword relevance on stemmed words, with typo tolerance ("mehs" finds "mesh").
// Without the embedding model, because its files are missing, the last two still work.
//
// Every result says why it matched, with the passage that fit best, so the list explains itself.
import { cosine } from './embed.js'
import { GENERIC, conceptsOf } from './thesaurus.js'
import { nearestTerm, terms } from './text.js'
import { stripInline } from '../format.js'

// How much each kind of passage counts in semantic similarity and in picking the passage shown as the reason, and
// that reason's label. BM25 term weights come from FIELD_TF instead.
const KIND = {
  question: { w: 1.0, label: 'Answers' },
  problem: { w: 1.0, label: 'Fixes' },
  title: { w: 1.0, label: 'Tutorial' },
  keyword: { w: 0.85, label: 'Topic' },
  summary: { w: 0.8, label: 'About' },
  overview: { w: 0.6, label: 'About' },
  step: { w: 0.55, label: 'Step' },
  fix: { w: 0.5, label: 'Fixes' },
}

// The passage-kind weight for semantic similarity and best-passage scores (unknown kinds count fully).
const kindWeight = (kind) => KIND[kind]?.w ?? 1

const BM25 = { k1: 1.2, b: 0.55 }
const FIELD_TF = { title: 3, question: 2, problem: 2, keyword: 2, summary: 1.2, overview: 0.8, fix: 0.6, step: 0.3 }

// Concept weights: a generic concept such as "create" says little about a tutorial, a specific one says a lot. In
// the index the weight multiplies the concept's hit count, which is capped at two. In a query it is the weight alone.
const CONCEPT_WEIGHT_INDEX = { generic: 0.5, specific: 1.5 }
const CONCEPT_WEIGHT_QUERY = { generic: 0.5, specific: 1.4 }
const MAX_CONCEPT_HITS = 2

// A query word that is not in the index but is a close typo of one that is counts for less than an exact word.
const TYPO_WEIGHT = 0.7

// Static-embedding cosines are about 0.4 for chance-level related English and 0.85 and up for a paraphrase. The
// semantic score maps that range onto 0 to 1.
const SEMANTIC_CHANCE_COSINE = 0.4
const SEMANTIC_RANGE = 0.42
const SEMANTIC_BEST_SHARE = 0.8 // weight of the best passage; the mean share is below
// BM25 is scaled by how strong the best match is, so a query that matches nothing well does not make its least-bad
// document look good. This is the raw score at which that scale reaches 1 - 1/e.
const BM25_CONFIDENCE_SCALE = 6
const SEMANTIC_SHARE = 0.55 // weight of the semantic score in the final score when the language model is loaded
const KEYWORD_SHARE = 0.45 // weight of the keyword score in that case
const SEMANTIC_MEAN_SHARE = 0.2 // weight of the mean of the three best passages
const STRONG_SCORE = 0.7

/**
 * Everything searchable about one tutorial.
 *
 * @param {object} tutorial A tutorial of the catalog.
 * @returns {Array<{kind: string, text: string, stepId?: string}>} Passages: the title, summary, questions,
 *   keywords, overview, troubleshooting problems and fixes, and steps.
 */
export function passagesOf(tutorial) {
  const passages = [
    { kind: 'title', text: tutorial.title },
    { kind: 'summary', text: tutorial.summary },
  ]
  for (const question of tutorial.questions || []) passages.push({ kind: 'question', text: question })
  for (const keyword of tutorial.keywords || []) passages.push({ kind: 'keyword', text: keyword })
  if (tutorial.overview) passages.push({ kind: 'overview', text: stripInline(tutorial.overview) })
  for (const entry of tutorial.troubleshooting || []) {
    passages.push({ kind: 'problem', text: entry.problem })
    if (entry.fix) passages.push({ kind: 'fix', text: stripInline(entry.fix) })
  }
  for (const step of tutorial.steps || []) {
    passages.push({ kind: 'step', text: `${step.title}. ${stripInline(step.text)}`, stepId: step.id })
  }
  return passages
}

const clamp01 = (x) => Math.max(0, Math.min(1, x))

/**
 * Indexes the catalog for search.
 *
 * @param {object} registry The catalog from buildRegistry().
 * @param {?object} [embedder] The sentence embedder from embed.js. Without it, passages get no vectors.
 * @returns {object} The index to pass to search().
 */
export function buildIndex(registry, embedder = null) {
  const docs = registry.tutorials.map((tutorial) => {
    const passages = passagesOf(tutorial).map((passage) => ({
      ...passage,
      terms: terms(passage.text),
      concepts: conceptsOf(passage.text),
    }))
    const termFrequency = new Map()
    let length = 0
    for (const passage of passages) {
      const fieldWeight = FIELD_TF[passage.kind] ?? 1
      for (const term of passage.terms) {
        termFrequency.set(term, (termFrequency.get(term) || 0) + fieldWeight)
        length += fieldWeight
      }
      if (passage.kind === 'step' || passage.kind === 'fix' || passage.kind === 'overview') continue
      for (const [id, hits] of passage.concepts) {
        const key = `@${id}`
        const conceptWeight = GENERIC.has(id) ? CONCEPT_WEIGHT_INDEX.generic : CONCEPT_WEIGHT_INDEX.specific
        termFrequency.set(key, (termFrequency.get(key) || 0) + fieldWeight * Math.min(hits, MAX_CONCEPT_HITS) * conceptWeight)
        length += fieldWeight
      }
    }
    if (embedder) for (const passage of passages) passage.vec = embedder.embed(passage.text)
    return { tutorial, passages, tf: termFrequency, len: length }
  })
  const df = new Map()
  for (const doc of docs) for (const term of doc.tf.keys()) df.set(term, (df.get(term) || 0) + 1)
  const avgLen = docs.reduce((sum, doc) => sum + doc.len, 0) / Math.max(1, docs.length)
  return { docs, df, avgLen, embedder, n: docs.length }
}

const idf = (index, term) => {
  const n = index.df.get(term) || 0
  return Math.log(1 + (index.n - n + 0.5) / (n + 0.5))
}

// Query terms with weights: the stems, with typos repaired, plus the concepts the query talks about.
function analyze(index, query) {
  const weights = new Map()
  const known = index.df
  for (const queryTerm of terms(query)) {
    let term = queryTerm
    let weight = 1
    if (!known.has(term)) {
      const nearest = nearestTerm(term, known.keys())
      if (!nearest) continue
      term = nearest
      weight = TYPO_WEIGHT
    }
    weights.set(term, Math.max(weights.get(term) || 0, weight))
  }
  const concepts = conceptsOf(query)
  for (const [id] of concepts) {
    weights.set(`@${id}`, GENERIC.has(id) ? CONCEPT_WEIGHT_QUERY.generic : CONCEPT_WEIGHT_QUERY.specific)
  }
  return { weights, concepts }
}

function bm25(index, doc, weights) {
  let score = 0
  for (const [term, queryWeight] of weights) {
    const frequency = doc.tf.get(term)
    if (!frequency) continue
    const lengthNorm = 1 - BM25.b + (BM25.b * doc.len) / index.avgLen
    score += queryWeight * idf(index, term) * ((frequency * (BM25.k1 + 1)) / (frequency + BM25.k1 * lengthNorm))
  }
  return score
}

// The meaning score of a tutorial: its passages ranked by cosine similarity to the query, weighted by passage kind.
// Returns the score from 0 to 1 and the best passage.
function semanticScore(doc, queryVector) {
  const similarities = doc.passages
    .map((passage) => ({ passage, similarity: cosine(queryVector, passage.vec) * kindWeight(passage.kind) }))
    .sort((a, b) => b.similarity - a.similarity)
  const top3 = similarities.slice(0, 3)
  const mean3 = top3.reduce((sum, entry) => sum + entry.similarity, 0) / top3.length
  const blended = SEMANTIC_BEST_SHARE * similarities[0].similarity + SEMANTIC_MEAN_SHARE * mean3
  return {
    score: clamp01((blended - SEMANTIC_CHANCE_COSINE) / SEMANTIC_RANGE),
    bestPassage: similarities[0].passage,
  }
}

// The passage that shares the most words and concepts with the query, which explains why a tutorial matched.
function mostSharedPassage(doc, queryTerms, concepts) {
  let best = null
  let bestScore = 0
  for (const passage of doc.passages) {
    let shared = 0
    for (const term of passage.terms) if (queryTerms.has(term)) shared += 1
    for (const [id] of concepts) if (passage.concepts.has(id)) shared += 1.5
    shared *= kindWeight(passage.kind)
    if (shared > bestScore) {
      bestScore = shared
      best = passage
    }
  }
  return best
}

/**
 * Searches the tutorials.
 *
 * @param {object} index The index from buildIndex().
 * @param {string} query What the user typed.
 * @param {object} [options]
 * @param {number} [options.limit=12] Most results returned.
 * @param {?string} [options.level] Only tutorials of this level.
 * @param {number} [options.minScore=0.28] Results scoring less are dropped.
 * @param {number} [options.relFloor=0.55] Results scoring less than this share of the best score are dropped.
 * @returns {Array<{tutorial: object, score: number, strong: boolean, parts: object, reason: ?object}>} The results,
 *   best first. `reason` is the passage that fit best, as { kind, label, text, stepId }.
 */
export function search(index, query, { limit = 12, level = null, minScore = 0.28, relFloor = 0.55 } = {}) {
  const trimmedQuery = String(query ?? '').trim()
  if (!trimmedQuery) return []
  const { weights, concepts } = analyze(index, trimmedQuery)
  const queryVector = index.embedder ? index.embedder.embed(trimmedQuery) : null
  const queryTerms = new Set(terms(trimmedQuery))
  const results = []
  const rawKeywordScores = index.docs.map((doc) => bm25(index, doc, weights))
  const maxRaw = Math.max(0, ...rawKeywordScores)
  for (const [docIndex, doc] of index.docs.entries()) {
    if (level && doc.tutorial.level !== level) continue

    let semantic = 0
    let semanticBest = null
    if (queryVector) {
      const meaning = semanticScore(doc, queryVector)
      semantic = meaning.score
      semanticBest = meaning.bestPassage
    }

    // Keyword relevance is how close the document is to the best-matching one, scaled by how strong that best
    // match is.
    const keyword = maxRaw > 0 ? (rawKeywordScores[docIndex] / maxRaw) * (1 - Math.exp(-maxRaw / BM25_CONFIDENCE_SCALE)) : 0

    let best = semanticBest
    if (!best || semantic < 0.15) best = mostSharedPassage(doc, queryTerms, concepts) ?? best

    const score = queryVector ? SEMANTIC_SHARE * semantic + KEYWORD_SHARE * keyword : keyword
    if (score < minScore) continue
    results.push({
      tutorial: doc.tutorial,
      score,
      parts: { sem: semantic, lex: keyword, cos: semanticBest ? cosine(queryVector, semanticBest.vec) : 0 },
      strong: score >= STRONG_SCORE,
      reason: best ? { kind: best.kind, label: KIND[best.kind]?.label ?? '', text: best.text, stepId: best.stepId } : null,
    })
  }
  results.sort((a, b) => b.score - a.score || a.tutorial.title.localeCompare(b.tutorial.title))
  // Drop the long tail: a result must be at least about half as good as the best one.
  const floor = results.length ? results[0].score * (relFloor ?? 0.55) : 0
  return results.filter((result) => result.score >= floor).slice(0, limit)
}
