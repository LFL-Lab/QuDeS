// The Design tab's "Design from targets" dialog (SQuADDS), with the API mocked.
//
// What the user can rely on:
// - nothing is shown while closed;
// - without the database the dialog says how big it is and where it goes, and downloads it only when asked, with
//   progress and a Cancel; a failed download says why;
// - with the database the worker is warmed up, the system picks which targets are asked for (units and defaults from
//   the backend), Find designs sends exactly those as numbers with the number of designs and the metric;
// - the results list the interpolated design first (chosen by default) and the closest simulated ones with their
//   parameters, the error to each target, L_j and the key sizes; targets outside the database's range are flagged;
// - "Add to the design" hands the chosen design to the backend with the document and gives the page the new document
//   and the notes; from another tool's design it asks first and starts a Qiskit Metal one;
// - "Apply to <id>" appears for a selected TransmonCross / CoupledLineTee and sets the sizes on that component;
// - a failed query or placement is shown, and the dialog stays open.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SquaddsDialog, { fmt, squaddsHref, targetsFromSearch } from './SquaddsDialog.jsx'
import { api } from '../api/client.js'

const TARGETS = {
  qubit_frequency_GHz: { label: 'Qubit frequency', symbol: 'f_q', unit: 'GHz', default: 4 },
  anharmonicity_MHz: { label: 'Anharmonicity', symbol: 'alpha', unit: 'MHz', default: -200 },
  cavity_frequency_GHz: { label: 'Resonator frequency', symbol: 'f_r', unit: 'GHz', default: 6.2 },
  kappa_kHz: { label: 'Resonator linewidth', symbol: 'kappa', unit: 'kHz', default: 120 },
  g_MHz: { label: 'Qubit-resonator coupling', symbol: 'g', unit: 'MHz', default: 70 },
}
const SYSTEMS = [
  { id: 'qubit_cavity', label: 'Qubit + quarter-wave resonator', targets: ['qubit_frequency_GHz', 'anharmonicity_MHz', 'cavity_frequency_GHz', 'kappa_kHz', 'g_MHz'], places: 'x' },
  { id: 'qubit', label: 'Qubit only', targets: ['qubit_frequency_GHz', 'anharmonicity_MHz'], places: 'y' },
  { id: 'cavity', label: 'Quarter-wave resonator only', targets: ['cavity_frequency_GHz', 'kappa_kHz'], places: 'z' },
]
const BASE = {
  data_dir: 'D:/app/user_data/squadds', dataset_dir: 'D:/app/user_data/squadds/SQuADDS_DB', download_bytes: 12058593, files: [],
  worker: { state: 'stopped' }, systems: SYSTEMS, targets: TARGETS, metrics: ['Euclidean', 'Manhattan', 'Chebyshev'],
  repo: 'SQuADDS/SQuADDS_DB', homepage: 'https://lfl-lab.github.io/SQuADDS', citation: 'Shanto et al., Quantum 8, 1465 (2024)',
}
const MISSING = { ...BASE, downloaded: false, download: { state: 'idle' } }
const READY = { ...BASE, downloaded: true, download_bytes: 0, download: { state: 'idle' }, worker: { state: 'ready' } }

const DESIGN = {
  qubit: { cross_length: '211.6um', claw: { claw_length: '190.9um' } }, claw: null,
  coupler: { component: 'CoupledLineTee', options: { coupling_length: '231um' } },
  resonator: { total_length: '3922um' }, Lj_nH: 13.31,
}
const RESULT = {
  system: 'qubit_cavity', targets: { qubit_frequency_GHz: 4, anharmonicity_MHz: -200, cavity_frequency_GHz: 6.2, kappa_kHz: 120, g_MHz: 70 },
  rows: [
    { id: '16535', params: { qubit_frequency_GHz: 3.8365, anharmonicity_MHz: -182.1, cavity_frequency_GHz: 6.429, kappa_kHz: 128.2, g_MHz: 67.6, Lj_nH: 13.31 },
      error: { qubit_frequency_GHz: -0.0409, anharmonicity_MHz: 0.0893, cavity_frequency_GHz: 0.037, kappa_kHz: 0.068, g_MHz: -0.034 },
      design: { ...DESIGN, qubit: { cross_length: '230um', claw: { claw_length: '210um' } } } },
    { id: '9252', params: { qubit_frequency_GHz: 4.0487 }, error: {}, design: DESIGN },
  ],
  interpolated: { id: 'interpolated', method: 'SQuADDS ScalingInterpolator', design: DESIGN },
  ranges: { qubit_frequency_GHz: [2.78, 6.11], g_MHz: [10.5, 132.9] }, outside: [], notes: [],
}
const METAL = { tool: 'metal', name: 'chip', chip: { size_x: 5, size_y: 3 }, instances: [], connections: [] }

function setup(props = {}) {
  const onDone = vi.fn()
  const onClose = vi.fn()
  render(<SquaddsDialog open doc={METAL} onDone={onDone} onClose={onClose} {...props} />)
  return { onDone, onClose }
}

describe('SquaddsDialog', () => {
  beforeEach(() => {
    vi.spyOn(api.squadds, 'status').mockResolvedValue(READY)
    vi.spyOn(api.squadds, 'warm').mockResolvedValue({ state: 'starting' })
    vi.spyOn(api.squadds, 'download').mockResolvedValue({ state: 'running' })
    vi.spyOn(api.squadds, 'cancelDownload').mockResolvedValue({ state: 'cancelled' })
    vi.spyOn(api.squadds, 'query').mockResolvedValue(RESULT)
    vi.spyOn(api.squadds, 'toDesign').mockResolvedValue({ doc: { ...METAL, instances: [{ id: 'Q1' }] }, added: ['Q1', 'CLT1'], notes: ['L_j = 13.3 nH'] })
  })
  afterEach(() => vi.restoreAllMocks())

  it('renders nothing when closed', () => {
    const { container } = render(<SquaddsDialog open={false} doc={METAL} onDone={() => {}} onClose={() => {}} />)
    expect(container).toBeEmptyDOMElement()
    expect(api.squadds.status).not.toHaveBeenCalled()
  })

  it('offers the download when the database is not here, and downloads only when asked', async () => {
    api.squadds.status.mockResolvedValue(MISSING)
    setup()
    expect(await screen.findByText(/is not on\s+this computer yet/)).toHaveTextContent('12.1 MB')
    expect(screen.getByText('D:/app/user_data/squadds/SQuADDS_DB')).toBeInTheDocument()
    expect(api.squadds.download).not.toHaveBeenCalled()
    expect(api.squadds.warm).not.toHaveBeenCalled()
    api.squadds.status.mockResolvedValue({ ...MISSING, download: { state: 'running', file: 'qubit.json', done_bytes: 3e6, total_bytes: 12e6 } })
    fireEvent.click(screen.getByRole('button', { name: /Download the database/ }))
    const progress = await screen.findByRole('status', { name: 'Download progress' })
    expect(progress).toHaveTextContent('3.0 MB of 12.0 MB')
    expect(api.squadds.download).toHaveBeenCalledTimes(1)
    fireEvent.click(within(progress).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.squadds.cancelDownload).toHaveBeenCalled())
  })

  it('says why a download failed', async () => {
    api.squadds.status.mockResolvedValue({ ...MISSING, download: { state: 'error', error: 'URLError: offline' } })
    setup()
    expect(await screen.findByRole('alert')).toHaveTextContent('The download failed: URLError: offline')
  })

  it('warms the worker and asks for the chosen system with its targets as numbers', async () => {
    setup()
    await screen.findByRole('radiogroup', { name: 'System' })
    expect(api.squadds.warm).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Qubit frequency (GHz)')).toHaveValue('4')
    fireEvent.click(screen.getByLabelText('Qubit only'))
    expect(screen.queryByLabelText('Resonator frequency (GHz)')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Qubit frequency (GHz)'), { target: { value: '4.5' } })
    fireEvent.change(screen.getByLabelText('Number of designs'), { target: { value: '3' } })
    fireEvent.change(screen.getByLabelText('Distance metric'), { target: { value: 'Manhattan' } })
    fireEvent.click(screen.getByRole('button', { name: /Find designs/ }))
    await waitFor(() => expect(api.squadds.query).toHaveBeenCalledWith({
      system: 'qubit', targets: { qubit_frequency_GHz: 4.5, anharmonicity_MHz: -200 }, num_top: 3, metric: 'Manhattan', interpolate: true,
    }))
  })

  it('takes starting targets from the page (the Schematic tab)', async () => {
    setup({ initialTargets: { qubit_frequency_GHz: 5.1 } })
    expect(await screen.findByLabelText('Qubit frequency (GHz)')).toHaveValue('5.1')
    expect(screen.getByLabelText('Anharmonicity (MHz)')).toHaveValue('-200')
  })

  it('links carry targets there and back', () => {
    const href = squaddsHref({ qubit_frequency_GHz: 5.682612345, anharmonicity_MHz: -344.8, bad: NaN })
    expect(href).toBe('/design?squadds=1&qubit_frequency_GHz=5.68261&anharmonicity_MHz=-344.8')
    expect(targetsFromSearch(href.split('?')[1])).toEqual({ qubit_frequency_GHz: 5.68261, anharmonicity_MHz: -344.8 })
    expect(targetsFromSearch('?tool=metal')).toBeNull()
    expect(targetsFromSearch('?squadds=1&g_MHz=fast')).toEqual({})
  })

  it('lists the interpolated design first and the closest ones with their errors', async () => {
    setup()
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    const table = await screen.findByRole('table', { name: 'Closest designs' })
    const rows = within(table).getAllByRole('row')
    expect(rows).toHaveLength(4)
    expect(rows[1]).toHaveTextContent('Interpolated')
    expect(within(rows[1]).getByRole('radio')).toBeChecked()
    expect(rows[2]).toHaveTextContent('#16535')
    expect(rows[2]).toHaveTextContent('3.837')
    expect(rows[2]).toHaveTextContent('-4.1 %')
    expect(rows[2]).toHaveTextContent('cross 230 µm, claw 210 µm, coupling 231 µm, meander 3922 µm')
    expect(rows[2]).toHaveTextContent('13.31')
  })

  it('flags targets outside the database', async () => {
    api.squadds.query.mockResolvedValue({ ...RESULT, outside: ['g_MHz'] })
    setup()
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    expect(await screen.findByText(/Outside the database's range/)).toHaveTextContent('Qubit-resonator coupling (10.5 to 132.9 MHz)')
  })

  it('adds the chosen design to a Qiskit Metal design', async () => {
    const { onDone } = setup({ chip: null })
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    fireEvent.click(await screen.findByLabelText('Choose design 16535'))
    fireEvent.click(screen.getByRole('button', { name: 'Add to the design' }))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(api.squadds.toDesign).toHaveBeenCalledWith(METAL, RESULT.rows[0].design, { mode: 'add', system: 'qubit_cavity', chip: null })
    expect(onDone).toHaveBeenCalledWith({ ...METAL, instances: [{ id: 'Q1' }] }, ['L_j = 13.3 nH'], ['Q1', 'CLT1'])
  })

  it('starts a Qiskit Metal design from another tool, after asking', async () => {
    const gds = { tool: 'gdsfactory', name: 'mine', foundry: 'generic', chip: { size_x: 4, size_y: 4 }, instances: [{ id: 'A' }], connections: [] }
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const { onDone } = setup({ doc: gds })
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    const start = await screen.findByRole('button', { name: 'Start a Qiskit Metal design with it' })
    fireEvent.click(start)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(api.squadds.toDesign).not.toHaveBeenCalled()
    fireEvent.click(start)
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const [base] = api.squadds.toDesign.mock.calls[0]
    expect(base).toMatchObject({ tool: 'metal', name: 'mine', chip: { size_x: 4, size_y: 4 }, instances: [], connections: [] })
  })

  it('applies the chosen sizes to the selected TransmonCross', async () => {
    const { onDone } = setup({ selected: { id: 'Xmon', component: 'TransmonCross' } })
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to Xmon' }))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(api.squadds.toDesign).toHaveBeenCalledWith(METAL, DESIGN, { mode: 'apply', target: 'Xmon' })
    expect(onDone.mock.calls[0][2]).toEqual(['Xmon'])
  })

  it('offers no Apply for a component SQuADDS cannot size', async () => {
    setup({ selected: { id: 'L1', component: 'LaunchpadWirebond' } })
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    await screen.findByRole('table', { name: 'Closest designs' })
    expect(screen.queryByRole('button', { name: /Apply to/ })).not.toBeInTheDocument()
  })

  it('shows a failed query or placement and stays open', async () => {
    api.squadds.query.mockRejectedValueOnce(new Error('400 Anharmonicity must be a number'))
    const { onDone, onClose } = setup()
    fireEvent.click(await screen.findByRole('button', { name: /Find designs/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Anharmonicity must be a number$/)
    api.squadds.toDesign.mockRejectedValueOnce(new Error('400 bad doc'))
    fireEvent.click(screen.getByRole('button', { name: /Find designs/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add to the design' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^bad doc$/)
    expect(onDone).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes', async () => {
    const { onClose } = setup()
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('formats numbers compactly', () => {
    expect(fmt(3.836545655)).toBe('3.837')
    expect(fmt(null)).toBe('–')
    expect(fmt(123456789)).toBe('1.23e+8')
  })
})
