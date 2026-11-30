import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'list-tutorials.mjs')
const REPO_ROOT = path.join(HERE, '..', '..')

describe('list-tutorials options', () => {
  it('--help prints the usage and writes no file', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'list-tutorials-'))
    const out = execFileSync(process.execPath, [SCRIPT, '--help'], { cwd: tmp, encoding: 'utf8' })
    expect(out).toContain('Usage')
    expect(fs.existsSync(path.join(tmp, '--help'))).toBe(false)
    expect(fs.existsSync(path.join(REPO_ROOT, '--help'))).toBe(false)
  })

  it('an unknown option fails and writes no file', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'list-tutorials-'))
    const r = spawnSync(process.execPath, [SCRIPT, '-x'], { cwd: tmp, encoding: 'utf8' })
    expect(r.status).not.toBe(0)
    expect(fs.existsSync(path.join(tmp, '-x'))).toBe(false)
    expect(fs.existsSync(path.join(REPO_ROOT, '-x'))).toBe(false)
  })
})
