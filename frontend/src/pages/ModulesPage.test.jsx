import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import ModulesPage from './ModulesPage.jsx'

// The Modules page (mounted by App at /modules/*): one subtab per module, the LOM module first; /modules opens it. The module page itself is stubbed: only the shell's routing and tab state are specified.
vi.mock('./SurfaceLossPage.jsx', () => ({ default: () => <p>surface loss page</p> }))
vi.mock('./JunctionAdmittancePage.jsx', () => ({ default: () => <p>admittance page</p> }))
vi.mock('./LomPage.jsx', () => ({ default: () => <p>lom page</p> }))
vi.mock('./EprPage.jsx', () => ({ default: () => <p>epr page</p> }))
vi.mock('./QcapCapacitancePage.jsx', () => ({ default: () => <p>qcap page</p> }))
vi.mock('./MeanderPage.jsx', () => ({ default: () => <p>meander page</p> }))
vi.mock('./CapacitanceDatabasePage.jsx', () => ({ default: () => <p>capacitance database page</p> }))

function Where() {
  return <output aria-label="path">{useLocation().pathname}</output>
}

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/modules/*" element={<><ModulesPage /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ModulesPage', () => {
  it('lists the modules as subtabs inside a tablist named Modules', () => {
    renderAt('/modules/lom')
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => [t.textContent, t.getAttribute('href')])).toEqual([
      ['LOM', '/modules/lom'],
      ['EPR', '/modules/epr'],
      ['Black-box quantization', '/modules/blackbox'],
      ['Transmon design', '/modules/transmon'],
      ['Coherence', '/modules/coherence'],
      ['Surface loss', '/modules/surface-loss'],
      ['Meander resonator', '/modules/meander'],
      ['QCap capacitance', '/modules/qcap'],
      ['Capacitance database', '/modules/capacitance-db'],
    ])
    expect(tabs[0]).toHaveAttribute('data-tour', 'modules-subtab-lom')
    expect(screen.getByRole('tablist', { name: 'Modules' })).toBeInTheDocument()
  })

  it('/modules/surface-loss lazy-loads the Surface loss module', async () => {
    renderAt('/modules/surface-loss')
    expect(await screen.findByText('surface loss page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Surface loss' })).toHaveAttribute('aria-selected', 'true')
  })

  it('/modules/meander lazy-loads the Meander resonator module', async () => {
    renderAt('/modules/meander')
    expect(await screen.findByText('meander page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Meander resonator' })).toHaveAttribute('aria-selected', 'true')
  })

  it('/modules/lom and /modules/epr lazy-load the LOM and EPR modules', async () => {
    renderAt('/modules/lom')
    expect(await screen.findByText('lom page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'LOM' })).toHaveAttribute('aria-selected', 'true')
    renderAt('/modules/epr')
    expect(await screen.findByText('epr page')).toBeInTheDocument()
  })

  it('/modules/blackbox lazy-loads Black-box quantization; /modules/admittance goes there too', async () => {
    renderAt('/modules/admittance')
    expect(await screen.findByText('admittance page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Black-box quantization' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByLabelText('path')).toHaveTextContent('/modules/blackbox')
  })

  it('/modules/qcap and /modules/capacitance-db lazy-load QCap capacitance and the Capacitance database', async () => {
    renderAt('/modules/qcap')
    expect(await screen.findByText('qcap page')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'QCap capacitance' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Capacitance database' })).toHaveAttribute('aria-selected', 'false')
    renderAt('/modules/capacitance-db')
    expect(await screen.findByText('capacitance database page')).toBeInTheDocument()
  })

  it('/modules opens the first module', async () => {
    renderAt('/modules')
    expect(await screen.findByText('lom page')).toBeInTheDocument()
    expect(screen.getByLabelText('path')).toHaveTextContent('/modules/lom')
  })
})
