import { Link } from 'react-router-dom'
import { ArrowUpRight, ChartLine, PencilRuler, Server, Shapes, Workflow } from 'lucide-react'
import './Home.css'

const WORKFLOWS = [
  {
    title: 'Build',
    items: [
      { to: '/schematic', label: 'Schematic', icon: Workflow, text: 'Draw and analyze a superconducting circuit.' },
      { to: '/design', label: 'Design', icon: PencilRuler, text: 'Place components, join their pins, and lay out the chip.' },
    ],
  },
  {
    title: 'Analyze',
    items: [
      { to: '/simulate', label: 'Simulate', icon: Shapes, text: 'Set ports and mesh, then build an Ansys model or a Palace run.' },
      { to: '/results', label: 'Results', icon: ChartLine, text: 'Inspect fields, S-parameters, and solver convergence.' },
      { to: '/hpc', label: 'HPC', icon: Server, text: 'Submit Slurm jobs and bring the results back.' },
    ],
  },
]

/** The quickest paths into the main QuDeS workflows. */
export default function Home() {
  return (
    <div className="home">
      <header className="home-hero">
        <img className="home-logo" src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={68} height={68} />
        <div>
          <h1>QuDeS</h1>
          <p className="home-fullname">Quantum Device Design &amp; Simulation</p>
        </div>
      </header>

      <div className="home-workflows">
        {WORKFLOWS.map(({ title, items }) => (
          <section key={title} className="home-workflow" aria-label={title}>
            <h2>{title}</h2>
            <ul>
              {items.map(({ to, label, icon: Icon, text }) => (
                <li key={to}>
                  <Link to={to} className="home-shortcut" aria-label={label}>
                    <Icon className="home-shortcut-icon" size={21} strokeWidth={1.65} aria-hidden="true" />
                    <div>
                      <span className="home-shortcut-label">{label}</span>
                      <p>{text}</p>
                    </div>
                    <ArrowUpRight className="home-shortcut-arrow" size={16} aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}
