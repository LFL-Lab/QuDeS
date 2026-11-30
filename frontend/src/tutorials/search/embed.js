// Sentence embeddings in the browser, with no neural network. potion-base-8M is a "static embedding" model: a
// WordPiece vocabulary with one vector per word piece. A text's vector is the mean of its word pieces' vectors,
// normalized to unit length (L2). Two texts with similar meaning end up with a high cosine similarity, such as "job
// stuck pending" and "waiting in the queue". See frontend/scripts/build-search-model.mjs for where the files come from.

const isPunct = (ch) => /[\p{P}\p{S}]/u.test(ch) || /[!-/:-@[-`{-~]/.test(ch)

/**
 * BERT-style normalization and pre-tokenization: lowercase, strip accents, and split on whitespace and punctuation.
 *
 * @param {*} text The text.
 * @returns {string[]} The words, with each punctuation character as a word of its own.
 */
export function preTokenize(text) {
  const clean = String(text)
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .toLowerCase()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000\uFFFD\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  const words = []
  let current = ''
  for (const char of clean) {
    if (/\s/u.test(char)) {
      if (current) words.push(current)
      current = ''
    } else if (isPunct(char)) {
      if (current) words.push(current)
      current = ''
      words.push(char)
    } else current += char
  }
  if (current) words.push(current)
  return words
}

/**
 * Splits a word into WordPiece vocabulary ids, greedy and longest match first.
 *
 * @param {string} word One word from preTokenize().
 * @param {Map<string, number>} vocab The vocabulary, from piece to id.
 * @param {object} [options]
 * @param {string} [options.prefix='##'] Marks a piece that continues a word.
 * @param {number} [options.unk=1] The id for an unknown word.
 * @param {number} [options.maxChars=100] Longer words count as unknown.
 * @returns {number[]} The piece ids, or [unk] when the word cannot be split.
 */
export function wordPiece(word, vocab, { prefix = '##', unk = 1, maxChars = 100 } = {}) {
  const chars = [...word]
  if (chars.length > maxChars) return [unk]
  const ids = []
  let start = 0
  while (start < chars.length) {
    let end = chars.length
    let found = null
    while (start < end) {
      const piece = (start > 0 ? prefix : '') + chars.slice(start, end).join('')
      const id = vocab.get(piece)
      if (id !== undefined) {
        found = id
        break
      }
      end--
    }
    if (found === null) return [unk]
    ids.push(found)
    start = end
  }
  return ids
}

/** Embeds text as the mean of the vectors of its word pieces, normalized to unit length. */
export class StaticEmbedder {
  constructor({ vocab, matrix, scales, dim, unk, prefix, maxChars }) {
    this.vocab = vocab // Map from piece to id
    this.matrix = matrix // Int8Array of rows * dim
    this.scales = scales // Float32Array with one scale per row
    this.dim = dim
    this.opts = { prefix, unk, maxChars }
  }

  /** The token ids of a text. Unknown pieces are dropped, as model2vec does. */
  ids(text) {
    const tokenIds = []
    for (const word of preTokenize(text)) {
      for (const id of wordPiece(word, this.vocab, this.opts)) if (id !== this.opts.unk) tokenIds.push(id)
    }
    return tokenIds
  }

  /**
   * The unit-length vector of a text.
   *
   * @param {string} text The text.
   * @returns {Float32Array} The mean of the word pieces' vectors scaled to length 1, or all zeros for no pieces.
   */
  embed(text) {
    const { dim, matrix, scales } = this
    const vector = new Float32Array(dim)
    for (const id of this.ids(text)) {
      const scale = scales[id]
      const base = id * dim
      for (let c = 0; c < dim; c++) vector[c] += matrix[base + c] * scale
    }
    let norm = 0
    for (let c = 0; c < dim; c++) norm += vector[c] * vector[c]
    norm = Math.sqrt(norm)
    if (norm > 0) for (let c = 0; c < dim; c++) vector[c] /= norm
    return vector
  }
}

/**
 * The cosine similarity of two unit-length vectors, which is their dot product.
 *
 * @param {ArrayLike<number>} a The first vector.
 * @param {ArrayLike<number>} b The second vector.
 * @returns {number} The similarity, 1 for the same direction.
 */
export const cosine = (a, b) => {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

/**
 * Builds an embedder from the three files written by build-search-model.mjs.
 *
 * @param {object} files
 * @param {object} files.meta Contents of meta.json: rows, dim, scaleOffset, unkToken, prefix, maxWordChars.
 * @param {string} files.vocabText Contents of vocab.txt, one piece per line, the line number being the id.
 * @param {Uint8Array} files.bytes Contents of embeddings.bin: the int8 matrix, then the float32 row scales.
 * @returns {StaticEmbedder} The embedder.
 */
export function embedderFromFiles({ meta, vocabText, bytes }) {
  const { rows, dim, scaleOffset } = meta
  const vocab = new Map()
  vocabText.split(/\r?\n/).forEach((piece, id) => vocab.set(piece, id)) // a Windows checkout may add CR
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const matrix = new Int8Array(buf, 0, rows * dim)
  const scales = new Float32Array(buf, scaleOffset, rows)
  return new StaticEmbedder({
    vocab,
    matrix,
    scales,
    dim,
    unk: vocab.get(meta.unkToken) ?? 1,
    prefix: meta.prefix,
    maxChars: meta.maxWordChars,
  })
}

let loading = null

// One model file, read with `read` (json, text or arrayBuffer). Rejects on an HTTP error.
const fetchModelFile = (url, read) =>
  fetch(url).then((response) => (response.ok ? read(response) : Promise.reject(new Error(response.status))))

/**
 * Fetches the model once per page load. It never rejects, so search silently falls back to its keyword and concept
 * layers when the files are missing.
 *
 * @param {string} [base='/tutorials/search-model/'] Where meta.json, vocab.txt and embeddings.bin are served.
 * @returns {Promise<?StaticEmbedder>} The embedder, or null when the model could not be loaded.
 */
export function loadEmbedder(base = `${import.meta.env.BASE_URL}tutorials/search-model/`) {
  if (!loading) {
    loading = (async () => {
      try {
        const [meta, vocabText, bin] = await Promise.all([
          fetchModelFile(base + 'meta.json', (response) => response.json()),
          fetchModelFile(base + 'vocab.txt', (response) => response.text()),
          fetchModelFile(base + 'embeddings.bin', (response) => response.arrayBuffer()),
        ])
        return embedderFromFiles({ meta, vocabText, bytes: new Uint8Array(bin) })
      } catch {
        return null
      }
    })()
  }
  return loading
}
