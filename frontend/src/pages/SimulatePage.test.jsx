import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import SimulatePage from './SimulatePage.jsx'

// The Simulate page (mounted by App at /simulate/*) is a shell with two subtabs:
//   - Setup (/simulate): the design page (Design.jsx) - design, simulation settings and builds;
//   - Mesh (/simulate/mesh): the initial mesh viewer (MeshViewer.jsx), lazy-loaded because three.js is large,
//     with a "Loading…" fallback while its chunk arrives.
// The subtabs are links (role="tab") inside a tablist named "Simulate"; the one matching the current address is
// aria-selected and has the "active" class. A trailing slash in the address does not change which tab is active.
// Only the open subtab is mounted - the design itself lives in a singleton and the settings in storage, so switching
// tabs loses nothing. Here both pages are stubbed: only the shell's routing and tab state are specified.
vi.mock('./Design.jsx', () => ({ default: () => <p>design page</p> }))
vi.mock('./MeshViewer.jsx', () => ({ default: () => <p>mesh page</p> }))

function Where() {
  return <output aria-label="path">{useLocation().pathname}</output>
}

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/simulate/*" element={<SimulatePage />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  )
}

describe('SimulatePage: Setup | Mesh subtabs', () => {
  it('lists the two subtabs in order with their addresses and tour anchors', () => {
    renderAt('/simulate')
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['Setup', 'Mesh'])
    expect(tabs[0]).toHaveAttribute('href', '/simulate')
    expect(tabs[1]).toHaveAttribute('href', '/simulate/mesh')
    expect(tabs[0]).toHaveAttribute('data-tour', 'simulate-subtab-setup')
    expect(tabs[1]).toHaveAttribute('data-tour', 'simulate-subtab-mesh')
    expect(screen.getByRole('tablist', { name: 'Simulate' })).toBeInTheDocument()
    expect(screen.getByRole('tabpanel')).toBeInTheDocument()
  })

  it('/simulate opens Setup: the design page is shown and the Setup tab is selected and active', () => {
    renderAt('/simulate')
    expect(screen.getByText('design page')).toBeInTheDocument()
    expect(screen.queryByText('mesh page')).toBeNull()
    const setup = screen.getByRole('tab', { name: 'Setup' })
    expect(setup).toHaveAttribute('aria-selected', 'true')
    expect(setup).toHaveClass('simulate-subtab', 'active')
    expect(screen.getByRole('tab', { name: 'Mesh' })).not.toHaveClass('active')
  })

  it('/simulate/mesh lazy-loads the mesh page and selects the Mesh tab', async () => {
    renderAt('/simulate/mesh')
    expect(await screen.findByText('mesh page')).toBeInTheDocument()
    expect(screen.queryByText('design page')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Mesh' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Setup' })).toHaveAttribute('aria-selected', 'false')
  })

  it('a trailing slash (/simulate/mesh/) still counts as the Mesh tab', async () => {
    renderAt('/simulate/mesh/')
    expect(await screen.findByText('mesh page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Mesh' })).toHaveAttribute('aria-selected', 'true')
  })

  it('clicking Mesh then Setup switches the address and mounts only the open subtab', async () => {
    renderAt('/simulate')
    fireEvent.click(screen.getByRole('tab', { name: 'Mesh' }))
    expect(await screen.findByText('mesh page')).toBeInTheDocument()
    expect(screen.getByLabelText('path')).toHaveTextContent('/simulate/mesh')
    expect(screen.queryByText('design page')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Setup' }))
    expect(screen.getByText('design page')).toBeInTheDocument()
    expect(screen.getByLabelText('path').textContent).toBe('/simulate')
    expect(screen.queryByText('mesh page')).toBeNull()
  })
})
