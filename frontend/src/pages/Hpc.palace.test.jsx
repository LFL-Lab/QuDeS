// The HPC page in Palace mode (/hpc?palace=<bundle folder>, from the Simulate page's "Build & send to HPC"):
// - the card is about a Palace bundle, not an .aedt project: no .aedt field, Solve or solve command
// - the setup commands and the palace command are the Palace ones (site defaults from hpc.palace), kept apart from
//   the AEDT setup
// - Preview and Submit go through api.palace (the bundle folder, the remote folder, the Slurm options with the
//   Palace setup / command), never api.hpc.submit / api.hpc.script
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { login, mockHpcApi, renderHpc, saved, SITE } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const BUNDLE = 'D:\\chips\\chipA_palace'
const URL = `/hpc?palace=${encodeURIComponent(BUNDLE)}`

let m
let palace
beforeEach(() => {
  localStorage.clear()
  m = mockHpcApi()
  palace = {
    script: vi.spyOn(api.palace, 'script').mockResolvedValue({ script: '#!/bin/bash\npalace job' }),
    submitBundle: vi.spyOn(api.palace, 'submitBundle').mockResolvedValue({ id: 'p1' }),
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function ready() {
  renderHpc(URL)
  login()
  await screen.findByRole('combobox', { name: 'Account' })
}

describe('Palace mode', () => {
  it('shows the bundle folder instead of the AEDT project fields', async () => {
    renderHpc(URL)
    expect(screen.getByRole('heading', { name: 'Submit a Palace job' })).toBeInTheDocument()
    expect(screen.getByLabelText('Palace bundle folder')).toHaveValue(BUNDLE)
    expect(screen.queryByPlaceholderText('D:\\...\\chip.aedt')).toBeNull()
    expect(screen.queryByLabelText('Solve')).toBeNull()
    expect(screen.queryByText(/Solve command/)).toBeNull()
    expect(screen.getByLabelText('Palace setup commands')).toBeInTheDocument()
    expect(screen.getByLabelText('Palace command')).toBeInTheDocument()
  })

  it('without ?palace the page is the AEDT one', () => {
    renderHpc('/hpc')
    expect(screen.getByRole('heading', { name: 'Submit an AEDT project' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Palace bundle folder')).toBeNull()
  })

  it('pre-fills the Palace setup and command from the site config, apart from the AEDT setup', async () => {
    m.config.mockResolvedValue({
      ...SITE,
      default_setup: 'module load ansysedt',
      palace: { default_setup: 'module load python\nsource ~/v/bin/activate', palace_cmd: 'apptainer exec p.sif palace' },
    })
    renderHpc(URL)
    await waitFor(() => expect(screen.getByLabelText('Palace setup commands')).toHaveValue('module load python\nsource ~/v/bin/activate'))
    expect(screen.getByLabelText('Palace command')).toHaveValue('apptainer exec p.sif palace')
    await waitFor(() => expect(saved().slurm.setup).toBe('module load ansysedt'))
  })

  it('keeps a Palace setup the user changed', async () => {
    localStorage.setItem('qudes.hpc.settings.v1', JSON.stringify({ palace: { setup: 'module load mine', palace_cmd: '' } }))
    m.config.mockResolvedValue({ ...SITE, palace: { default_setup: 'module load site', palace_cmd: '' } })
    renderHpc(URL)
    await waitFor(() => expect(m.config).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByLabelText('Partition')).toHaveValue('main'))
    expect(screen.getByLabelText('Palace setup commands')).toHaveValue('module load mine')
  })

  it('Preview asks the Palace endpoint for the script with the Palace setup and command', async () => {
    await ready()
    fireEvent.change(screen.getByLabelText('Palace setup commands'), { target: { value: 'module load py' } })
    fireEvent.change(screen.getByLabelText('Palace command'), { target: { value: 'palace' } })
    fireEvent.click(screen.getByRole('button', { name: /Preview job script/ }))
    expect(await screen.findByText(/palace job/)).toBeInTheDocument()
    expect(m.script).not.toHaveBeenCalled()
    const slurm = palace.script.mock.calls[0][0]
    expect(slurm).toMatchObject({ setup: 'module load py', palace_cmd: 'palace', partition: 'main', job_name: 'chipA_palace' })
  })

  it('Submit sends the bundle folder, the remote folder and the options to api.palace', async () => {
    await ready()
    fireEvent.click(screen.getByLabelText(/Download the results automatically/))
    fireEvent.click(screen.getByRole('button', { name: /Submit to Slurm/ }))
    await waitFor(() => expect(palace.submitBundle).toHaveBeenCalled())
    const req = palace.submitBundle.mock.calls[0][0]
    expect(req).toMatchObject({ bundle_dir: BUNDLE, auto_fetch: true })
    expect(req.remote_base).toBeTruthy()
    expect(req.slurm.partition).toBe('main')
    expect(req.slurm.device).toBe('CPU')
    expect(m.submit).not.toHaveBeenCalled()
  })

  it('a GPU job: the device and the GPUs go with the options', async () => {
    await ready()
    fireEvent.change(screen.getByLabelText('Palace device'), { target: { value: 'GPU' } })
    fireEvent.change(screen.getByLabelText('GPUs (total)'), { target: { value: 'a100:2' } })
    fireEvent.click(screen.getByRole('button', { name: /Submit to Slurm/ }))
    await waitFor(() => expect(palace.submitBundle).toHaveBeenCalled())
    expect(palace.submitBundle.mock.calls[0][0].slurm).toMatchObject({ device: 'GPU', gpus: 'a100:2' })
  })

  it('Submit needs a bundle folder', async () => {
    await ready()
    fireEvent.change(screen.getByLabelText('Palace bundle folder'), { target: { value: '  ' } })
    expect(screen.getByRole('button', { name: /Submit to Slurm/ })).toBeDisabled()
  })

  it('a rejected submit is shown in the error banner', async () => {
    palace.submitBundle.mockRejectedValue(new Error('400 sbatch failed: invalid account'))
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /Submit to Slurm/ }))
    expect(await screen.findByText('sbatch failed: invalid account')).toBeInTheDocument()
  })
})

describe('the Palace section without coming from a build', () => {
  const INFO = {
    dir: BUNDLE, kind: 'driven', name: 'chipA', mesh: { prebuilt: true, mesher: 'meshwell' }, signals: ['Q1', 'R1'],
    ports: { lumped: 1, wave: 2, junction: 1 }, solver: { min_ghz: 4, max_ghz: 8 },
    files: { 'design.gds': true, 'manifest.json': true, 'qudes_palace_run.py': true, 'mesh.msh': false },
  }

  it('the job type switch opens it, remembered; the bundle is described, mesh only goes with the options', async () => {
    const info = vi.spyOn(api.palace, 'bundleInfo').mockResolvedValue(INFO)
    renderHpc('/hpc')
    login()
    await screen.findByRole('combobox', { name: 'Account' })
    fireEvent.click(screen.getByRole('tab', { name: 'Palace bundle' }))
    expect(screen.getByRole('heading', { name: 'Submit a Palace job' })).toBeInTheDocument()
    await waitFor(() => expect(saved().job_kind).toBe('palace'))
    fireEvent.change(screen.getByLabelText('Palace bundle folder'), { target: { value: BUNDLE } })
    const summary = await screen.findByTestId('bundle-summary')
    expect(info).toHaveBeenCalledWith(BUNDLE)
    expect(summary).toHaveTextContent('Driven (S-parameters) 4-8 GHz')
    expect(summary).toHaveTextContent('2 conductor(s), 1 lumped / 2 wave port(s), 1 junction(s)')
    expect(summary).toHaveTextContent('mesh from the Mesh page (meshwell)')
    expect(summary).toHaveTextContent('missing: mesh.msh')
    fireEvent.click(screen.getByLabelText('Mesh only'))
    fireEvent.click(screen.getByRole('button', { name: /Preview job script/ }))
    await waitFor(() => expect(palace.script).toHaveBeenCalled())
    expect(palace.script.mock.calls[0][0]).toMatchObject({ mesh_only: true })
    fireEvent.click(screen.getByRole('tab', { name: 'AEDT project' }))
    expect(screen.getByRole('heading', { name: 'Submit an AEDT project' })).toBeInTheDocument()
  })

  it('a cluster that runs Palace only opens on it; its AEDT tab says where to log in for AEDT', async () => {
    m.config.mockResolvedValue({
      ...SITE, name: 'Cluster B', jobs: ['palace'],
      clusters: [{ name: 'Main', host: 'main.example', port: 22, jobs: ['aedt', 'palace'] },
        { name: 'Cluster B', host: SITE.host, port: 22, jobs: ['palace'] }],
    })
    renderHpc('/hpc')
    expect(await screen.findByRole('heading', { name: 'Submit a Palace job' })).toBeInTheDocument()
    expect(saved().job_kind).toBeUndefined() // not the user's choice: a Main login opens on their usual tab
    fireEvent.click(screen.getByRole('tab', { name: 'AEDT project' }))
    expect(screen.getByTestId('aedt-elsewhere')).toHaveTextContent(
      'Cluster B does not run AEDT jobs - its nodes are for Palace (the Palace bundle tab). To submit an AEDT project, log in to Main (main.example) above.')
    expect(screen.queryByPlaceholderText('D:\\...\\chip.aedt')).toBeNull()
    expect(screen.queryByRole('button', { name: /Submit to Slurm/ })).toBeNull()
  })

  it('a folder that is not a bundle says so', async () => {
    vi.spyOn(api.palace, 'bundleInfo').mockRejectedValue(new Error('400 C:/tmp/x is not a Palace bundle (no manifest.json)'))
    renderHpc('/hpc')
    fireEvent.click(screen.getByRole('tab', { name: 'Palace bundle' }))
    fireEvent.change(screen.getByLabelText('Palace bundle folder'), { target: { value: 'C:/tmp/x' } })
    expect(await screen.findByText(/is not a Palace bundle/)).toBeInTheDocument()
  })
})
