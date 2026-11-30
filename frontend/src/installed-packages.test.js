import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const packageJsonPath = path.resolve(import.meta.dirname, '..', 'package.json')
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'))

const RUNTIME_DEPENDENCIES = ['react', 'react-dom', 'react-router-dom', 'lucide-react']

describe('runtime dependencies are actually installed', () => {
  it.each(RUNTIME_DEPENDENCIES)('%s resolves and is declared in package.json', async (name) => {
    expect(packageJson.dependencies).toHaveProperty(name)
    await expect(import(name)).resolves.toBeDefined()
  })
})

describe('package.json keeps the runtime dependencies out of devDependencies', () => {
  it('every runtime dependency this suite exercises is a real "dependencies" entry, not devDependencies', () => {
    for (const name of RUNTIME_DEPENDENCIES) {
      expect(packageJson.devDependencies ?? {}).not.toHaveProperty(name)
    }
  })
})

describe('the fonts are bundled, not loaded from a server', () => {
  it.each(['@fontsource/ibm-plex-sans', '@fontsource/ibm-plex-mono'])('%s is a runtime dependency', (name) => {
    expect(packageJson.dependencies).toHaveProperty(name)
  })

  it('index.html and the global styles name no font service', () => {
    const html = readFileSync(path.resolve(import.meta.dirname, '..', 'index.html'), 'utf-8')
    const css = readFileSync(path.resolve(import.meta.dirname, 'index.css'), 'utf-8')
    expect(html + css).not.toMatch(/fonts\.(googleapis|gstatic)\.com/)
  })
})
