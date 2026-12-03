import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { firstLoad, markdown, report } from './bundle-report.mjs'

const MANIFEST = {
  'index.html': { file: 'assets/index.js', isEntry: true, imports: ['_vendor.js'], css: ['assets/index.css'],
    dynamicImports: ['src/pages/Home.jsx', 'src/pages/Big.jsx'] },
  '_vendor.js': { file: 'assets/vendor.js' },
  'src/pages/Home.jsx': { file: 'assets/Home.js', isDynamicEntry: true, imports: ['_shared.js'] },
  '_shared.js': { file: 'assets/shared.js', css: ['assets/shared.css'] },
  'src/pages/Big.jsx': { file: 'assets/Big.js', isDynamicEntry: true, imports: ['_shared.js'] },
}

describe('bundle report', () => {
  it('counts the entry and its static imports, and a lazy route with its own imports', () => {
    expect([...firstLoad(MANIFEST)].sort()).toEqual(['assets/index.css', 'assets/index.js', 'assets/vendor.js'])
    expect([...firstLoad(MANIFEST, ['src/pages/Home.jsx'])].sort()).toEqual([
      'assets/Home.js', 'assets/index.css', 'assets/index.js', 'assets/shared.css', 'assets/shared.js',
      'assets/vendor.js',
    ])
  })

  it('reads sizes from a build folder and says which routes are part of another chunk', () => {
    const dist = mkdtempSync(join(tmpdir(), 'bundle-'))
    mkdirSync(join(dist, '.vite'))
    mkdirSync(join(dist, 'assets'))
    writeFileSync(join(dist, '.vite', 'manifest.json'), JSON.stringify(MANIFEST))
    for (const f of ['index.js', 'vendor.js', 'Home.js', 'shared.js', 'Big.js', 'index.css', 'shared.css']) {
      writeFileSync(join(dist, 'assets', f), 'x'.repeat(f === 'Big.js' ? 5000 : 100))
    }
    const r = report(dist, ['src/pages/Home.jsx', 'src/pages/Settings.jsx'])
    expect(r.firstLoad.files).toBe(6)
    expect(r.firstLoad.raw).toBe(600)
    expect(r.total.files).toBe(7)
    expect(r.chunks[0].file).toBe('assets/Big.js')
    expect(r.routesInOtherChunks).toEqual(['src/pages/Settings.jsx'])
    expect(markdown(r)).toContain('Part of another chunk, not one of their own: src/pages/Settings.jsx')
  })
})
