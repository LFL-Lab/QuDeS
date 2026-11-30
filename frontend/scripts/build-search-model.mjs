// Builds the tiny offline language model behind the tutorial search.
//
//   node scripts/build-search-model.mjs        (from frontend/; or: npm run tutorials:model)
//
// The model is minishlab/potion-base-8M (MIT license): a "static embedding" model - a WordPiece
// vocabulary plus one 256-number vector per word piece, distilled from the BGE-base sentence
// transformer. A sentence's meaning vector is just the average of its word pieces' vectors, so
// the browser needs no neural network, no WebAssembly and no network access: it loads this
// ~7.5 MB file once and embeds a query in well under a millisecond.
//
// We quantize the 29528 x 256 float32 table (30 MB) to int8 with one scale per row, and write
//   public/tutorials/search-model/vocab.txt     one word piece per line (line number = id)
//   public/tutorials/search-model/embeddings.bin  int8 matrix, then float32 row scales
//   public/tutorials/search-model/meta.json
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, '..', 'public', 'tutorials', 'search-model')
const BASE = 'https://huggingface.co/minishlab/potion-base-8M/resolve/main/'
const CACHE = path.join(os.tmpdir(), 'potion-base-8M')

async function fetchCached(name) {
  const file = path.join(CACHE, name)
  if (fs.existsSync(file)) return fs.readFileSync(file)
  fs.mkdirSync(CACHE, { recursive: true })
  const res = await fetch(BASE + name, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  fs.writeFileSync(file, buf)
  return buf
}

const tokenizer = JSON.parse((await fetchCached('tokenizer.json')).toString('utf8'))
const safetensors = await fetchCached('model.safetensors')

const headerLen = Number(safetensors.readBigUInt64LE(0))
const header = JSON.parse(safetensors.subarray(8, 8 + headerLen).toString('utf8'))
const { dtype, shape, data_offsets: [from, to] } = header.embeddings
if (dtype !== 'F32') throw new Error(`unexpected dtype ${dtype}`)
const [rows, dim] = shape
const body = safetensors.subarray(8 + headerLen + from, 8 + headerLen + to)
const floats = new Float32Array(body.buffer, body.byteOffset, rows * dim)

// vocab: id -> word piece
const vocab = new Array(rows).fill('')
for (const [tok, id] of Object.entries(tokenizer.model.vocab)) vocab[id] = tok
for (const t of tokenizer.added_tokens) vocab[t.id] = t.content

const q = new Int8Array(rows * dim)
const scales = new Float32Array(rows)
for (let r = 0; r < rows; r++) {
  let max = 0
  for (let c = 0; c < dim; c++) max = Math.max(max, Math.abs(floats[r * dim + c]))
  const scale = max / 127 || 1
  scales[r] = scale
  for (let c = 0; c < dim; c++) q[r * dim + c] = Math.round(floats[r * dim + c] / scale)
}

fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(path.join(OUT, 'vocab.txt'), vocab.join('\n'))
fs.writeFileSync(path.join(OUT, 'embeddings.bin'), Buffer.concat([Buffer.from(q.buffer), Buffer.from(scales.buffer)]))
fs.writeFileSync(
  path.join(OUT, 'meta.json'),
  JSON.stringify(
    {
      model: 'minishlab/potion-base-8M',
      license: 'MIT',
      rows,
      dim,
      unkToken: tokenizer.model.unk_token,
      prefix: tokenizer.model.continuing_subword_prefix,
      maxWordChars: tokenizer.model.max_input_chars_per_word,
      scaleOffset: rows * dim,
    },
    null,
    1,
  ),
)
console.log(`wrote ${rows} x ${dim} int8 embeddings to ${path.relative(process.cwd(), OUT)}`)
