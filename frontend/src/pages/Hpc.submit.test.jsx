// The HPC page, part 2: choosing the local .aedt (Browse / Last build / URL
// from the Simulate page), the Slurm resource fields and their checks
// (checkSlurm problems disable Preview and Submit), the job script preview and
// the submit payload.
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { login, mockHpcApi, renderHpc, saved, SITE, STORE_KEY } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const field = (name) => screen.getByText(name, { selector: '.hpc-field > span' }).parentElement
const aedtInput = () => screen.getByPlaceholderText('D:\\...\\chip.aedt')
const previewBtn = () => screen.getByRole('button', { name: /Preview job script/ })
const submitBtn = () => screen.getByRole('button', { name: /Submit to Slurm/ })
const problems = () => screen.queryByRole('alert', { name: 'Job settings to fix' })

let m
beforeEach(() => {
  localStorage.clear()
  m = mockHpcApi()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function readyToSubmit(path = 'D:\\chips\\chipA.aedt') {
  renderHpc()
  login()
  await screen.findByRole('combobox', { name: 'Account' })
  fireEvent.change(aedtInput(), { target: { value: path } })
}

describe('local .aedt project', () => {
  it('Browse opens the native dialog in the current project folder and takes the chosen file', async () => {
    m.pickAedt.mockResolvedValue({ path: 'D:\\chips\\new\\chipB.aedt' })
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: '  D:\\chips\\old\\chipA.aedt ' } })
    fireEvent.click(within(field('Local .aedt project')).getByRole('button', { name: /Browse/ }))
    await waitFor(() => expect(aedtInput()).toHaveValue('D:\\chips\\new\\chipB.aedt'))
    expect(m.pickAedt).toHaveBeenCalledWith('D:\\chips\\old')
  })

  it('Browse with no path yet starts wherever the dialog likes (null); canceling keeps the path', async () => {
    renderHpc()
    fireEvent.click(within(field('Local .aedt project')).getByRole('button', { name: /Browse/ }))
    await waitFor(() => expect(m.pickAedt).toHaveBeenCalledWith(null))
    expect(aedtInput()).toHaveValue('')
  })

  it('a failing file dialog shows its message', async () => {
    m.pickAedt.mockRejectedValue(new Error('500 No display for the file dialog'))
    renderHpc()
    fireEvent.click(within(field('Local .aedt project')).getByRole('button', { name: /Browse/ }))
    expect(await screen.findByText('No display for the file dialog')).toBeInTheDocument()
  })

  it('Last build takes the .aedt of the current Ansys build job', async () => {
    m.currentJob.mockResolvedValue({ id: 3, paths: { aedt: 'D:\\builds\\chip.aedt' } })
    renderHpc()
    fireEvent.click(screen.getByRole('button', { name: 'Last build' }))
    await waitFor(() => expect(aedtInput()).toHaveValue('D:\\builds\\chip.aedt'))
    expect(m.currentJob).toHaveBeenCalledWith(0)
  })

  it('Last build without any build says so', async () => {
    renderHpc()
    fireEvent.click(screen.getByRole('button', { name: 'Last build' }))
    expect(await screen.findByText(/No build yet - build a project on the Simulate page first/)).toBeInTheDocument()
  })

  it('Last build errors are shown without their status code, like every other error on the page', async () => {
    m.currentJob.mockRejectedValue(new Error('500 boom'))
    renderHpc()
    fireEvent.click(screen.getByRole('button', { name: 'Last build' }))
    expect(await screen.findByText('boom')).toBeInTheDocument()
    expect(screen.queryByText('500 boom')).not.toBeInTheDocument()
  })

  it('coming from the Simulate page (?aedt=&target=): path and solve target are filled in with a notice', async () => {
    renderHpc('/hpc?aedt=D%3A%5Cb%5Cchip.aedt&target=Q1%3ANominal%3ASetup1')
    expect(aedtInput()).toHaveValue('D:\\b\\chip.aedt')
    expect(screen.getByText(/Built on the Simulate page and ready to submit \(solving Q1:Nominal:Setup1\)\. Connect above first\./))
      .toBeInTheDocument()
    await waitFor(() => expect(saved().slurm.solve_target).toBe('Q1:Nominal:Setup1'))
    login()
    expect(screen.getByText(/ready to submit/)).not.toHaveTextContent('Connect above first')
  })
})

describe('resources and their checks', () => {
  it('shows the eight resource fields with their #SBATCH flag as tooltip and the defaults (8 CPUs, 32G)', async () => {
    renderHpc()
    const flags = {
      Nodes: 'nodes', 'Tasks (total)': 'ntasks', 'Tasks per node': 'ntasks-per-node',
      'CPUs per task': 'cpus-per-task', 'Memory per node': 'mem', 'Memory per CPU': 'mem-per-cpu',
      'GPUs (total)': 'gpus', 'GPUs per node': 'gpus-per-node',
    }
    for (const [label, flag] of Object.entries(flags)) {
      expect(screen.getByLabelText(label)).toHaveAttribute('title', `#SBATCH --${flag}`)
    }
    expect(screen.getByLabelText('CPUs per task')).toHaveValue('8')
    expect(screen.getByLabelText('Memory per node')).toHaveValue('32G')
    expect(screen.getByLabelText('Nodes')).toHaveValue('')
    expect(problems()).toBeNull()
    await waitFor(() => expect(previewBtn()).toBeEnabled())
  })

  it('memory per node and memory per CPU exclude each other', () => {
    renderHpc()
    const perNode = screen.getByLabelText('Memory per node')
    const perCpu = screen.getByLabelText('Memory per CPU')
    expect(perCpu).toBeDisabled() // 32G per node is set
    fireEvent.change(perNode, { target: { value: '' } })
    expect(perCpu).toBeEnabled()
    fireEvent.change(perCpu, { target: { value: '4G' } })
    expect(perNode).toBeDisabled()
    expect(saved().slurm).toMatchObject({ mem: '', mem_per_cpu: '4G' })
  })

  it('lists the problems and disables Preview and Submit until they are fixed', async () => {
    await readyToSubmit()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.change(screen.getByLabelText('CPUs per task'), { target: { value: 'many' } })
    fireEvent.change(within(field('Time limit')).getByRole('textbox'), { target: { value: '4 hours' } })
    const list = problems()
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'CPUs per task must be a whole number above 0.',
      'Time limit must look like 04:00:00 or 1-00:00:00.',
    ])
    expect(previewBtn()).toBeDisabled()
    expect(previewBtn()).toHaveAttribute('title', 'Fix the job settings first')
    expect(submitBtn()).toBeDisabled()
    fireEvent.change(screen.getByLabelText('CPUs per task'), { target: { value: '4' } })
    fireEvent.change(within(field('Time limit')).getByRole('textbox'), { target: { value: '04:00:00' } })
    expect(problems()).toBeNull()
    expect(submitBtn()).toBeEnabled()
  })

  it('checks against the chosen partition\'s biggest node from the site resources', async () => {
    m.config.mockResolvedValue({
      ...SITE,
      resources: {
        title: 'Specs',
        tables: [{ title: 'Nodes', columns: ['Partition', 'CPUs/node', 'Memory/node'], partition_column: 0,
          rows: [['main', 16, '64 GB'], ['bigmem', 64, '1024 GB']] }],
      },
    })
    renderHpc()
    await waitFor(() => expect(screen.getByLabelText('Partition')).toHaveValue('main'))
    fireEvent.change(screen.getByLabelText('CPUs per task'), { target: { value: '32' } })
    expect(problems()).toHaveTextContent('32 CPUs per node is more than the biggest main node has (16).')
    fireEvent.change(screen.getByLabelText('Partition'), { target: { value: 'bigmem' } })
    expect(problems()).toBeNull()
  })
})

describe('what runs in parallel (tasks x CPUs)', () => {
  const hint = () => screen.getByTestId('parallel-hint')

  it('says what the resources mean for AEDT: one frequency point at a time per task', async () => {
    renderHpc()
    await screen.findByLabelText('CPUs per task')
    expect(hint()).toHaveTextContent('1 task × 8 CPUs = 8 cores') // the defaults: small, no warning
    expect(hint()).not.toHaveClass('warn')
    expect(hint()).toHaveTextContent('spread over the 1 task')
  })

  it('warns when many cores are in one task - frequencies are then solved one at a time - and says splitting costs memory', async () => {
    renderHpc()
    fireEvent.change(await screen.findByLabelText('CPUs per task'), { target: { value: '64' } })
    expect(hint()).toHaveClass('warn')
    expect(hint()).toHaveTextContent('1 task × 64 CPUs = 64 cores')
    expect(hint()).toHaveTextContent('AEDT solves one frequency point at a time')
    expect(hint()).toHaveTextContent('rebuilds the mesh and matrices in its own memory')
    // It is advice, not an error: the job can still be previewed and submitted.
    expect(problems()).toBeNull()
  })

  it('splitting the cores over tasks clears the warning and counts the tasks', async () => {
    renderHpc()
    fireEvent.change(await screen.findByLabelText('CPUs per task'), { target: { value: '8' } })
    fireEvent.change(screen.getByLabelText('Tasks (total)'), { target: { value: '8' } })
    expect(hint()).not.toHaveClass('warn')
    expect(hint()).toHaveTextContent('8 tasks × 8 CPUs = 64 cores')
    fireEvent.change(screen.getByLabelText('Nodes'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Tasks per node'), { target: { value: '4' } })
    expect(hint()).toHaveTextContent('8 tasks × 8 CPUs = 64 cores') // 2 nodes x 4 tasks
  })
})

describe('preview script', () => {
  it('asks the backend for the script with the project file name and the Slurm settings', async () => {
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: 'D:\\chips\\chipA.aedt' } })
    await waitFor(() => expect(previewBtn()).toBeEnabled())
    fireEvent.click(previewBtn())
    expect(await screen.findByText(/#SBATCH --partition=main/)).toHaveClass('hpc-script')
    expect(m.script).toHaveBeenCalledWith('chipA.aedt', expect.objectContaining({ partition: 'main', cpus: 8, mem: '32G' }))
  })

  it('works before login and without a project (placeholder name project.aedt)', async () => {
    renderHpc()
    await waitFor(() => expect(previewBtn()).toBeEnabled())
    fireEvent.click(previewBtn())
    await waitFor(() => expect(m.script).toHaveBeenCalledWith('project.aedt', expect.any(Object)))
  })

  it('stays shown when a refresh sets equal settings (logging in), and hides when a value changes', async () => {
    // the cluster's answer keeps every remembered choice: its refresh of the settings changes no value
    localStorage.setItem(STORE_KEY, JSON.stringify({ storage: 'home', slurm: { account: 'acct_b' } }))
    renderHpc()
    await waitFor(() => expect(previewBtn()).toBeEnabled())
    fireEvent.click(previewBtn())
    expect(await screen.findByText(/#SBATCH --partition=main/)).toBeInTheDocument()
    login()
    await screen.findByRole('combobox', { name: 'Account' })
    await waitFor(() => expect(m.userInfo).toHaveBeenCalled())
    expect(screen.getByText(/#SBATCH --partition=main/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Nodes'), { target: { value: '3' } })
    expect(screen.queryByText(/#SBATCH --partition=main/)).toBeNull()
  })

  it('shows a backend refusal', async () => {
    m.script.mockRejectedValue(new Error('400 cpus: too many'))
    renderHpc()
    await waitFor(() => expect(previewBtn()).toBeEnabled())
    fireEvent.click(previewBtn())
    expect(await screen.findByText('cpus: too many')).toBeInTheDocument()
  })
})

describe('submit', () => {
  it('is disabled until logged in with a project and an existing remote folder', async () => {
    renderHpc()
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    expect(submitBtn()).toBeDisabled()
    expect(submitBtn()).toHaveAttribute('title', 'Connect first')
    login()
    const storage = await screen.findByRole('combobox', { name: 'Storage' })
    expect(submitBtn()).toBeDisabled() // no project yet
    fireEvent.change(aedtInput(), { target: { value: 'D:\\c.aedt' } })
    expect(submitBtn()).toBeEnabled()
    expect(submitBtn()).toHaveAttribute('title', 'Upload the project and sbatch it')
    fireEvent.change(storage, { target: { value: 'proj_x' } }) // exists: false
    expect(submitBtn()).toBeDisabled()
  })

  it('sends the project, remote_base = storage path + subfolder, the Slurm settings and auto_fetch, then reloads the jobs', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ storage: 'scratch', subfolder: '/runs/', auto_fetch: false }))
    await readyToSubmit('D:\\chips\\chipA.aedt')
    await waitFor(() => expect(screen.getByLabelText('Account')).toHaveValue('acct_b'))
    fireEvent.change(screen.getByLabelText('Nodes'), { target: { value: '2' } })
    m.jobs.mockClear()
    fireEvent.click(submitBtn())
    await waitFor(() => expect(m.submit).toHaveBeenCalledTimes(1))
    expect(m.submit.mock.calls[0][0]).toEqual({
      aedt_path: 'D:\\chips\\chipA.aedt',
      remote_base: '/scratch/alice/runs',
      auto_fetch: false,
      slurm: expect.objectContaining({ partition: 'main', account: 'acct_b', nodes: '2', cpus: 8, mem: '32G', time: '04:00:00' }),
    })
    await waitFor(() => expect(m.jobs).toHaveBeenCalledWith(false))
  })

  it('uses the typed remote_base when the cluster has no storage places', async () => {
    m.userInfo.mockResolvedValue({ accounts: [], default_account: null, storage: [] })
    renderHpc()
    login()
    await waitFor(() => expect(screen.queryByLabelText('Storage')).toBeNull())
    fireEvent.change(aedtInput(), { target: { value: 'D:\\c.aedt' } })
    fireEvent.click(submitBtn())
    await waitFor(() => expect(m.submit).toHaveBeenCalledWith(expect.objectContaining({ remote_base: '~/aedt_runs' })))
  })

  it('shows a failed submit and becomes clickable again', async () => {
    m.submit.mockRejectedValue(new Error('409 upload failed: disk quota exceeded'))
    await readyToSubmit()
    fireEvent.click(submitBtn())
    expect(await screen.findByText('upload failed: disk quota exceeded')).toBeInTheDocument()
    expect(submitBtn()).toBeEnabled()
  })

  it('disables the page actions while one is running', async () => {
    let finish
    m.submit.mockReturnValue(new Promise((r) => (finish = r)))
    await readyToSubmit()
    fireEvent.click(submitBtn())
    await waitFor(() => expect(previewBtn()).toBeDisabled())
    expect(within(field('Local .aedt project')).getByRole('button', { name: /Browse/ })).toBeDisabled()
    finish({})
    await waitFor(() => expect(previewBtn()).toBeEnabled())
  })
})

describe('the AEDT project path', () => {
  it('a typed project is kept when the page is left and opened again (like the Palace bundle folder)', async () => {
    const first = renderHpc()
    const path = 'D:\\sims\\chipA\\chipA.aedt'
    fireEvent.change(aedtInput(), { target: { value: path } })
    await waitFor(() => expect(saved().aedt_path).toBe(path))
    first.unmount()
    renderHpc()
    expect(aedtInput()).toHaveValue(path)
  })
})
