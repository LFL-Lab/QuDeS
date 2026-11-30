// `node scripts/check-tutorials-catalog.mjs` (from frontend/ or the repository root): exits 1 when docs/tutorials.md
// differs from what scripts/list-tutorials.mjs generates from the tutorials now. The pre-commit hook runs it.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const committed = path.join(HERE, '..', '..', 'docs', 'tutorials.md')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tutorials-'))
const fresh = path.join(dir, 'tutorials.md')
try {
  execFileSync(process.execPath, [path.join(HERE, 'list-tutorials.mjs'), fresh], { stdio: 'ignore' })
  const norm = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  if (norm(fresh) !== norm(committed)) {
    console.error('docs/tutorials.md is out of date. Run: cd frontend && node scripts/list-tutorials.mjs')
    process.exit(1)
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
