// HPC page (/hpc), part 2: where the job goes on the cluster - storage
// places, subfolder, the remote folder browser - plus accounts, partitions and
// the site reference card. All /api/hpc/* traffic is faked (see hpc-login.spec.js).
//
// Rules
//   - Site config (GET /hpc/config) supplies the host, default subfolder
//     ("aedt_runs") and the partition list; the default partition is used
//     unless the user's saved one is on the list. Partitions show by name with
//     the purpose as tooltip. With no site partitions the field is free text.
//   - After login (status "connected") GET /hpc/user-info gives the Slurm
//     accounts and the storage places (home, scratch, project folders; each
//     with a path and whether it exists). The Account dropdown then lists the
//     accounts (default marked) and picks the default unless a remembered one
//     is still valid; Storage picks the first place (home) unless a remembered
//     one is still there.
//   - "Remote folder" = storage place + "/" + Subfolder. Underneath the page
//     prints the resulting absolute path, or explains: connect first / looking
//     up / place not found on the cluster / the user-info error.
//   - Browse (remote) opens the folder browser dialog, confined to the storage
//     place: breadcrumbs, Up, Refresh, New folder, click a folder to enter it,
//     "Use this folder" writes the choice back as a subfolder relative to the
//     place (empty when the place itself is chosen), Escape/Cancel closes.
//   - If the storage list is empty for the cluster the page falls back to a
//     single typed "Remote folder" (default ~/aedt_runs).
//   - The site reference card (partitions, node table with the chosen
//     partition's rows highlighted) shows only when logged in to the site host.
import { expect, test } from '@playwright/test'
import { HPC_SITE_WITH_RESOURCES, mockHpc } from './pages-helpers.js'

const storage = (page) => page.getByRole('combobox', { name: 'Storage' })
const subfolder = (page) => page.getByLabel('Subfolder')
const remotePath = (page) => page.locator('.hpc-remote-path')
const remoteBrowse = (page) => page.getByRole('button', { name: 'Browse', exact: true }).nth(1) // [0] = local .aedt file; exact: the sidebar has "Browser tabs"
const dialog = (page) => page.getByRole('dialog', { name: 'Browse the HPC folders' })

async function openHpc(page, opts) {
  const ctl = await mockHpc(page, opts)
  await page.goto('/hpc')
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue('login.cluster.edu')
  return ctl
}
async function login(page, ctl) {
  ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
  await expect(page.getByRole('status')).toContainText('Connected to')
}

test.describe('partition and account', () => {
  test('partitions list by name with their purpose as tooltip; the site default is selected', async ({ page }) => {
    await openHpc(page)
    const sel = page.getByRole('combobox', { name: 'Partition' })
    await expect(sel.locator('option')).toHaveText(['main', 'gpu', 'bigmem'])
    await expect(sel).toHaveValue('main')
    await expect(sel).toHaveAttribute('title', 'General CPU jobs')
    await sel.selectOption('gpu')
    await expect(sel).toHaveAttribute('title', 'GPU nodes')
  })

  test('a saved partition that is on the site list is kept across reload; an unknown one is replaced by the default', async ({ page }) => {
    await openHpc(page)
    await page.getByRole('combobox', { name: 'Partition' }).selectOption('bigmem')
    await page.reload()
    await expect(page.getByRole('combobox', { name: 'Partition' })).toHaveValue('bigmem')
    await page.evaluate(() => {
      const k = 'qudes.hpc.settings.v1'
      const s = JSON.parse(localStorage.getItem(k))
      s.slurm.partition = 'retired_queue'
      localStorage.setItem(k, JSON.stringify(s))
    })
    await page.reload()
    await expect(page.getByRole('combobox', { name: 'Partition' })).toHaveValue('main')
  })

  test('without site partitions the partition is a free-text box', async ({ page }) => {
    await openHpc(page, { site: { host: 'login.cluster.edu', port: 22, default_subfolder: 'aedt_runs', partitions: [] } })
    await expect(page.getByRole('combobox', { name: 'Partition' })).toHaveCount(0)
    await page.getByLabel('Partition').fill('debug')
    await page.reload()
    await expect(page.getByLabel('Partition')).toHaveValue('debug')
  })

  test('the account is a free-text box before login, then a dropdown of the user accounts with the default selected', async ({ page }) => {
    const ctl = await openHpc(page)
    const acct = page.getByLabel('Account')
    await expect(acct).toHaveAttribute('placeholder', 'listed after you connect')
    await login(page, ctl)
    const sel = page.getByRole('combobox', { name: 'Account' })
    await expect(sel.locator('option')).toHaveText(['acct_a', 'acct_b (default)'])
    await expect(sel).toHaveValue('acct_b')
    await sel.selectOption('acct_a')
    await expect(sel).toHaveValue('acct_a')
  })

  test('a user without Slurm accounts sees "no Slurm accounts found"', async ({ page }) => {
    const ctl = await openHpc(page, { userInfo: { accounts: [], default_account: null, storage: [
      { name: 'home', kind: 'home', path: '/home/alice', exists: true }] } })
    await login(page, ctl)
    await expect(page.getByLabel('Account')).toHaveAttribute('placeholder', 'no Slurm accounts found')
  })
})

test.describe('remote folder (storage place + subfolder)', () => {
  test('before login the page says the folders are listed after connecting', async ({ page }) => {
    await openHpc(page)
    await expect(remotePath(page)).toHaveText('Your home, scratch and project folders are listed after you connect.')
    await expect(storage(page)).toBeDisabled()
    await expect(storage(page)).toHaveText('Connect first')
    await expect(subfolder(page)).toHaveValue('aedt_runs')
    await expect(remoteBrowse(page)).toBeDisabled()
    await expect(remoteBrowse(page)).toHaveAttribute('title', 'Connect first')
  })

  test('after login the places are listed, home is chosen, and the full remote path is shown', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await expect(storage(page).locator('option')).toHaveText(['home', 'scratch', 'proj_x (project)'])
    await expect(storage(page)).toHaveValue('home')
    await expect(remotePath(page)).toHaveText('/home/alice/aedt_runs')
    await storage(page).selectOption('scratch')
    await expect(remotePath(page)).toHaveText('/scratch/alice/aedt_runs')
    await subfolder(page).fill('/runs/chip1/')
    await expect(remotePath(page)).toHaveText('/scratch/alice/runs/chip1') // slashes around the subfolder are trimmed
    await subfolder(page).fill('')
    await expect(remotePath(page)).toHaveText('/scratch/alice')
  })

  test('the tooltip of a place is its absolute path', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await expect(storage(page).locator('option[value="scratch"]')).toHaveAttribute('title', '/scratch/alice')
  })

  test('a place that does not exist on the cluster is flagged and blocks Browse', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await storage(page).selectOption('proj_x')
    await expect(remotePath(page)).toHaveText('proj_x not found on the cluster (tried /project/proj_x/alice).')
    await expect(remotePath(page)).toHaveClass(/bad/)
    await expect(remoteBrowse(page)).toBeDisabled()
  })

  test('the chosen place and subfolder are remembered across a reload (and re-checked after login)', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await storage(page).selectOption('scratch')
    await subfolder(page).fill('mine')
    await page.reload()
    await expect(subfolder(page)).toHaveValue('mine')
    // The socket re-announces the still-open login after the reload.
    await expect(page.getByRole('status')).toContainText('Connected to')
    await expect(storage(page)).toHaveValue('scratch')
    await expect(remotePath(page)).toHaveText('/scratch/alice/mine')
  })

  test('if /user-info fails, the reason is shown instead of the path', async ({ page }) => {
    const ctl = await openHpc(page, { userInfo: { error: 'Could not run id on the cluster' } })
    await login(page, ctl)
    await expect(remotePath(page)).toHaveText('Could not read your folders and accounts: Could not run id on the cluster')
    await expect(remotePath(page)).toHaveClass(/bad/)
  })

  test('a cluster without storage places falls back to a typed remote folder (~/aedt_runs)', async ({ page }) => {
    const ctl = await openHpc(page, { userInfo: { accounts: [], default_account: null, storage: [] } })
    await login(page, ctl)
    await expect(storage(page)).toHaveCount(0)
    await expect(page.getByText('Remote folder', { exact: true })).toBeVisible()
    await expect(page.locator('.hpc-field', { hasText: 'Remote folder' }).getByRole('textbox')).toHaveValue('~/aedt_runs')
  })
})

test.describe('remote folder browser', () => {
  async function openBrowser(page) {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await storage(page).selectOption('scratch')
    await remoteBrowse(page).click()
    await expect(dialog(page)).toBeVisible()
    return ctl
  }

  test('opens at the current remote folder inside the place, listing folders and files with sizes', async ({ page }) => {
    const ctl = await openBrowser(page)
    await expect(dialog(page).locator('.rb-here')).toHaveText('/scratch/alice/aedt_runs')
    await expect(dialog(page).locator('.rb-item')).toHaveText(['chipA_1', 'summary.csv 3.0 MB'])
    await expect(dialog(page).locator('.rb-item.dir')).toHaveCount(1)
    await expect(dialog(page).locator('.rb-item.file')).toHaveCount(1)
    expect(ctl.calls('/ls')[0].query.path).toBe('/scratch/alice/aedt_runs')
  })

  test('clicking a folder enters it; breadcrumbs and Up go back; Up is disabled at the place root', async ({ page }) => {
    await openBrowser(page)
    const crumbs = dialog(page).getByRole('navigation', { name: 'Folder path' })
    await dialog(page).getByRole('button', { name: 'chipA_1' }).click()
    await expect(dialog(page).locator('.rb-here')).toHaveText('/scratch/alice/aedt_runs/chipA_1')
    await expect(dialog(page).getByText('Empty folder.')).toBeVisible()
    await expect(crumbs.getByRole('button')).toHaveText(['/scratch/alice', 'aedt_runs', 'chipA_1'])
    await dialog(page).getByRole('button', { name: 'Up one folder' }).click()
    await expect(dialog(page).locator('.rb-here')).toHaveText('/scratch/alice/aedt_runs')
    await crumbs.getByRole('button', { name: '/scratch/alice' }).click()
    await expect(dialog(page).locator('.rb-here')).toHaveText('/scratch/alice')
    await expect(dialog(page).getByRole('button', { name: 'Up one folder' })).toBeDisabled()
    await expect(dialog(page).locator('.rb-item')).toHaveText(['aedt_runs', 'old', 'log.txt 5 B'])
  })

  test('"Use this folder" stores it as a subfolder relative to the place', async ({ page }) => {
    await openBrowser(page)
    await dialog(page).getByRole('button', { name: 'Up one folder' }).click()
    await dialog(page).getByRole('button', { name: 'old', exact: true }).click()
    await dialog(page).getByRole('button', { name: 'Use this folder' }).click()
    await expect(dialog(page)).toHaveCount(0)
    await expect(subfolder(page)).toHaveValue('old')
    await expect(remotePath(page)).toHaveText('/scratch/alice/old')
  })

  test('choosing the place root itself clears the subfolder', async ({ page }) => {
    await openBrowser(page)
    await dialog(page).getByRole('button', { name: 'Up one folder' }).click()
    await dialog(page).getByRole('button', { name: 'Use this folder' }).click()
    await expect(subfolder(page)).toHaveValue('')
    await expect(remotePath(page)).toHaveText('/scratch/alice')
  })

  test('New folder creates a folder on the cluster and enters it', async ({ page }) => {
    const ctl = await openBrowser(page)
    await dialog(page).getByRole('button', { name: 'New folder' }).click()
    await dialog(page).getByLabel('New folder name').fill('sweep1')
    await dialog(page).getByRole('button', { name: 'Create' }).click()
    await expect(dialog(page).locator('.rb-here')).toHaveText('/scratch/alice/aedt_runs/sweep1')
    expect(ctl.calls('/mkdir')[0].body).toEqual({ parent: '/scratch/alice/aedt_runs', name: 'sweep1' })
  })

  test('an empty new-folder name creates nothing', async ({ page }) => {
    const ctl = await openBrowser(page)
    await dialog(page).getByRole('button', { name: 'New folder' }).click()
    await dialog(page).getByRole('button', { name: 'Create' }).click()
    await expect(dialog(page).getByLabel('New folder name')).toHaveCount(0)
    expect(ctl.calls('/mkdir')).toHaveLength(0)
  })

  test('Escape in the name box only cancels the new folder; Escape again closes the dialog', async ({ page }) => {
    await openBrowser(page)
    await dialog(page).getByRole('button', { name: 'New folder' }).click()
    await dialog(page).getByLabel('New folder name').press('Escape')
    await expect(dialog(page).getByLabel('New folder name')).toHaveCount(0)
    await expect(dialog(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
  })

  test('Cancel, the X button and a click outside close the dialog without changing the subfolder', async ({ page }) => {
    await openBrowser(page)
    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog(page)).toHaveCount(0)
    await remoteBrowse(page).click()
    await dialog(page).getByRole('button', { name: 'Close' }).click()
    await expect(dialog(page)).toHaveCount(0)
    await remoteBrowse(page).click()
    await page.mouse.click(5, 5)
    await expect(dialog(page)).toHaveCount(0)
    await expect(subfolder(page)).toHaveValue('aedt_runs')
  })

  test('a start folder that does not exist yet falls back to the place root', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await storage(page).selectOption('scratch')
    await subfolder(page).fill('not/created/yet')
    await remoteBrowse(page).click()
    await expect(dialog(page).locator('.rb-here')).toHaveText('/scratch/alice')
  })

  test('a folder that cannot be read shows the error and keeps the dialog usable', async ({ page }) => {
    const ctl = await openBrowser(page)
    delete ctl.fs['/scratch/alice/aedt_runs/chipA_1']
    await dialog(page).getByRole('button', { name: 'chipA_1' }).click()
    await expect(dialog(page).locator('.shape-error')).toContainText('No such folder')
    await expect(dialog(page).getByRole('button', { name: 'Cancel' })).toBeEnabled()
  })

  test('Refresh reloads the current folder', async ({ page }) => {
    const ctl = await openBrowser(page)
    ctl.fs['/scratch/alice/aedt_runs'].push({ name: 'fresh', dir: true })
    await dialog(page).getByRole('button', { name: 'Refresh' }).click()
    await expect(dialog(page).getByRole('button', { name: 'fresh', exact: true })).toBeVisible()
  })
})

test.describe('site reference card', () => {
  test('lists partitions and nodes; rows of the chosen partition are highlighted', async ({ page }) => {
    const ctl = await openHpc(page, { site: HPC_SITE_WITH_RESOURCES })
    await login(page, ctl)
    const card = page.locator('details.hpc-resources')
    await expect(card.locator('summary')).toContainText('Cluster specs')
    await card.locator('summary').click()
    await expect(card.getByText('Nodes and partitions of the cluster.')).toBeVisible()
    await expect(card.getByRole('heading', { name: 'Partitions' })).toBeVisible()
    await expect(card.locator('tr.hpc-res-hit')).toHaveCount(2) // "main" in both tables
    await expect(card.locator('tr.hpc-res-hit').first()).toContainText('General CPU jobs')
    await page.getByRole('combobox', { name: 'Partition' }).selectOption('bigmem')
    await expect(card.locator('tr.hpc-res-hit')).toHaveCount(2)
    await expect(card.locator('tr.hpc-res-hit').nth(1)).toContainText('1024 GB')
    await expect(card.getByText('Memory is per node.')).toBeVisible()
    await expect(card.getByRole('link', { name: /Source/ })).toHaveAttribute('href', 'https://example.invalid/specs')
    await expect(card).toContainText('last updated 2026-01-01')
  })

  test('is absent when the site config has no resources', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await expect(page.locator('details.hpc-resources')).toHaveCount(0)
  })
})
