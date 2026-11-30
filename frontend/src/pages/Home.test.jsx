import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import Home from './Home.jsx'

// Home: the landing page. A hero with the app icon, the name and its spelled-out form, and five cards
// linking to the tools. It makes no API calls (no connection badge or library versions).
function renderHome() {
  return render(
    <MemoryRouter>
      <Home />
    </MemoryRouter>,
  )
}

describe('Home page', () => {
  it('shows the icon, the name and the spelled-out name', () => {
    const { container } = renderHome()
    expect(screen.getByRole('heading', { name: 'QuDeS', level: 1 })).toBeInTheDocument()
    expect(screen.getByText('Quantum Device Design & Simulation')).toBeInTheDocument()
    const logo = container.querySelector('img.home-logo')
    expect(logo).toHaveAttribute('src', '/favicon.svg')
    expect(logo).toHaveAttribute('alt', '') // decorative: the name is right next to it
  })

  it('shows no connection badge or library versions, and asks the backend nothing', () => {
    const { container } = renderHome()
    expect(container.querySelector('.status-line')).toBeNull()
    for (const text of [/Connect/, /Qiskit Metal \d/, /pyaedt/, /Python \d/]) {
      expect(screen.queryByText(text)).toBeNull()
    }
  })

  it('has shortcut cards linking to Schematic, Design, Simulate, Results and HPC, each with a one-line description', () => {
    renderHome()
    expect(screen.getByRole('link', { name: 'Schematic' })).toHaveAttribute('href', '/schematic')
    expect(screen.getByRole('link', { name: 'Design' })).toHaveAttribute('href', '/design')
    expect(screen.getByRole('link', { name: 'Simulate' })).toHaveAttribute('href', '/simulate')
    expect(screen.getByRole('link', { name: 'Results' })).toHaveAttribute('href', '/results')
    expect(screen.getByRole('link', { name: 'HPC' })).toHaveAttribute('href', '/hpc')
    expect(screen.getByText(/Import a Qiskit Metal, gdswell or gdsfactory design/)).toBeInTheDocument()
    expect(screen.getByText(/solve it with scikit-rf .*JosephsonCircuits .*scqubits .*each in its own editor/)).toBeInTheDocument()
    expect(screen.getByText(/join their pins/)).toBeInTheDocument()
    expect(screen.getByText(/submit Slurm jobs/)).toBeInTheDocument()
  })
})
