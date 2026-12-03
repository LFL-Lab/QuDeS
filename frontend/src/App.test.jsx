import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'

// App: the sidebar plus the routes. The pages themselves are stubbed - each
// has its own tests; here only which page a URL shows is checked. Every page
// but Home is lazy-loaded behind a Suspense "Loading…" fallback.
vi.mock('./pages/Home.jsx', () => ({ default: () => <p>home page</p> }))
vi.mock('./pages/Design.jsx', () => ({ default: () => <p>design page</p> }))
vi.mock('./pages/Layout.jsx', () => ({ default: () => <p>layout page</p> }))
vi.mock('./pages/Hpc.jsx', () => ({ default: () => <p>hpc page</p> }))
vi.mock('./pages/MeshViewer.jsx', () => ({ default: () => <p>mesh page</p> }))

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  )
}

describe('App routing', () => {
  beforeEach(() => localStorage.clear())

  it.each([
    ['/', 'home page'],
    ['/design', 'layout page'],
    ['/simulate', 'design page'],
  ])('%s shows the %s next to the sidebar', async (path, text) => {
    renderAt(path)
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument()
  })

  it('/simulate has two subtabs: Setup (the design page) open, Mesh a link to /simulate/mesh', async () => {
    renderAt('/simulate')
    const tabs = await screen.findByRole('tablist', { name: 'Simulate' })
    const setup = screen.getByRole('tab', { name: 'Setup' })
    const mesh = screen.getByRole('tab', { name: 'Mesh' })
    expect(tabs).toContainElement(setup)
    expect(setup).toHaveAttribute('aria-selected', 'true')
    expect(mesh).toHaveAttribute('aria-selected', 'false')
    expect(mesh).toHaveAttribute('href', '/simulate/mesh')
    expect(screen.getByText('design page')).toBeInTheDocument()
  })

  it('/simulate/mesh lazy-loads the mesh page under the Mesh subtab', async () => {
    renderAt('/simulate/mesh')
    expect(await screen.findByText('mesh page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Mesh' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('design page')).toBeNull()
  })

  it('/mesh redirects to the Mesh subtab', async () => {
    renderAt('/mesh')
    expect(await screen.findByText('mesh page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Mesh' })).toHaveAttribute('aria-selected', 'true')
  })

  it('/hpc lazy-loads the HPC page', async () => {
    renderAt('/hpc')
    expect(await screen.findByText('hpc page')).toBeInTheDocument()
  })

  it('an unknown URL shows no page, only the sidebar', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) // router's "No routes matched"
    renderAt('/nope')
    expect(screen.queryByText(/ page$/)).toBeNull()
    expect(screen.getByRole('navigation')).toBeInTheDocument()
    warn.mockRestore()
  })
})
