import { Link } from 'react-router-dom'
import { ChartLine, PencilRuler, Server, Shapes, Workflow } from 'lucide-react'
import './Home.css'

const SHORTCUTS = [
  {
    to: '/schematic',
    label: 'Schematic',
    icon: Workflow,
    text: 'Draw a circuit and solve it with scikit-rf (S-parameters, qubit modes), JosephsonCircuits (harmonic balance of Josephson circuits) or scqubits (levels, wavefunctions and coherence of qubits and circuits), each in its own editor.',
  },
  {
    to: '/design',
    label: 'Design',
    icon: PencilRuler,
    text: 'Place components, join their pins, and build the layout with Qiskit Metal, gdswell, gdsfactory or DeviceLayout.jl.',
  },
  {
    to: '/simulate',
    label: 'Simulate',
    icon: Shapes,
    text: 'Import a Qiskit Metal, gdswell or gdsfactory design, place ports and junctions, set the mesh and build the Ansys model.',
  },
  {
    to: '/results',
    label: 'Results',
    icon: ChartLine,
    text: 'Browse the S-parameters, convergence, mesh and solver profile of an AEDT project, exported by a background non-graphical AEDT session (no AEDT window to open).',
  },
  {
    to: '/hpc',
    label: 'HPC',
    icon: Server,
    text: 'Log in to the cluster, submit Slurm jobs, watch the queue and bring the results back.',
  },
]

/**
 * Landing page: the app name and one shortcut card per main workflow page.
 *
 * @returns {JSX.Element}
 */
export default function Home() {
  return (
    <div className="home">
      <header className="home-hero">
        <img className="home-logo" src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={120} height={120} />
        <div>
          <h1>QuDeS</h1>
          <p className="home-fullname">Quantum Device Design &amp; Simulation</p>
        </div>
      </header>

      <div className="shortcut-grid">
        {SHORTCUTS.map((shortcut) => (
          <Link key={shortcut.to} to={shortcut.to} className="shortcut-card" aria-label={shortcut.label}>
            <shortcut.icon className="shortcut-icon" size={34} strokeWidth={1.5} aria-hidden="true" />
            <span className="shortcut-label">{shortcut.label}</span>
            <span className="shortcut-text">{shortcut.text}</span>
          </Link>
        ))}
      </div>
    </div>
  )
}
