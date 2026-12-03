// `node scripts/bundle-report.mjs [dist folder] [--json out.json] [--route src/pages/Home.jsx ...]`: what a production
// build makes the browser load. Reads <dist>/.vite/manifest.json (vite.config.js turns the manifest on) and reports
//
//   - first load: the files index.html requests at once (its entry chunk and every chunk and stylesheet that chunk
//     imports statically), plus, for each --route, that module's chunk and its static imports (a page the home route
//     loads lazily still counts, so moving code into a lazy chunk the first screen needs does not shrink the number);
//   - every chunk, largest first, raw and gzipped (gzip level 9, close to what a server sends);
//   - the total of all JavaScript and CSS.
//
// The report goes to stdout as Markdown, to $GITHUB_STEP_SUMMARY when set (a CI job's summary), and as JSON with --json.
// It never fails a build: budgets come later, once there are baselines to set them from.
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

export function firstLoad(manifest, routes = []) {
  const files = new Set()
  const seen = new Set()
  const visit = (key) => {
    if (seen.has(key) || !manifest[key]) return
    seen.add(key)
    const chunk = manifest[key]
    files.add(chunk.file)
    for (const css of chunk.css || []) files.add(css)
    for (const dep of chunk.imports || []) visit(dep)
  }
  for (const [key, chunk] of Object.entries(manifest)) if (chunk.isEntry) visit(key)
  for (const route of routes) visit(route)
  return files
}

export function report(dist, routes = []) {
  const manifestPath = join(dist, '.vite', 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`${manifestPath} is missing: build with the manifest on (vite.config.js)`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const size = (file) => {
    const data = readFileSync(join(dist, file))
    return { file, raw: data.length, gzip: gzipSync(data, { level: 9 }).length }
  }
  const all = new Set()
  for (const chunk of Object.values(manifest)) {
    all.add(chunk.file)
    for (const css of chunk.css || []) all.add(css)
  }
  const chunks = [...all].filter((f) => /\.(js|css)$/.test(f)).map(size).sort((a, b) => b.gzip - a.gzip)
  const first = [...firstLoad(manifest, routes)].filter((f) => /\.(js|css)$/.test(f)).map(size)
  const sum = (list, key) => list.reduce((n, c) => n + c[key], 0)
  const missing = routes.filter((r) => !manifest[r])
  return {
    routes,
    routesInOtherChunks: missing,
    firstLoad: { files: first.length, raw: sum(first, 'raw'), gzip: sum(first, 'gzip'), list: first },
    total: { files: chunks.length, raw: sum(chunks, 'raw'), gzip: sum(chunks, 'gzip') },
    chunks,
    distBytes: dirBytes(dist),
  }
}

function dirBytes(dir) {
  let n = 0
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) n += statSync(join(entry.parentPath, entry.name)).size
  }
  return n
}

const kB = (n) => `${(n / 1024).toFixed(1)} kB`

export function markdown(r, title = 'Web bundle') {
  const lines = [
    `### ${title}`,
    '',
    `First load (entry${r.routes.length ? ' + ' + r.routes.join(', ') : ''}): **${kB(r.firstLoad.gzip)} gzip**, ` +
      `${kB(r.firstLoad.raw)} raw, ${r.firstLoad.files} files.`,
    `All JavaScript and CSS: ${kB(r.total.gzip)} gzip, ${kB(r.total.raw)} raw, ${r.total.files} files. ` +
      `Whole build folder: ${kB(r.distBytes)}.`,
  ]
  if (r.routesInOtherChunks.length) {
    lines.push(`Part of another chunk, not one of their own: ${r.routesInOtherChunks.join(', ')}.`)
  }
  lines.push('', '| Largest chunks | gzip | raw |', '|---|---:|---:|')
  for (const c of r.chunks.slice(0, 15)) lines.push(`| ${c.file} | ${kB(c.gzip)} | ${kB(c.raw)} |`)
  return lines.join('\n') + '\n'
}

function main(argv) {
  let dist = 'dist'
  let json = null
  const routes = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') json = argv[++i]
    else if (argv[i] === '--route') routes.push(argv[++i])
    else dist = argv[i]
  }
  if (!routes.length) routes.push('src/pages/Home.jsx')
  const r = report(resolve(dist), routes)
  const md = markdown(r, `Web bundle (${dist})`)
  process.stdout.write(md)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n')
  if (json) writeFileSync(json, JSON.stringify(r, null, 1))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
