// Home page, main navigation (Sidebar), unknown routes and backend-offline
// behavior. Mostly runs against the real backend; the HPC page that some
// tests open is answered by mockHpc (no cluster), and the "info" variants of
// Home are answered by page.route so version strings are deterministic.
//
// How the shell works
//   - Every page is rendered next to the Sidebar: a <nav aria-label="Main
//     navigation"> with the brand "QuDeS", a Search button (it opens the Ctrl+K command palette), the links Home (/),
//     Schematic (/schematic), Design (/design), GDS 4 Fab (/gds4fab), Simulate (/simulate; Mesh is its subtab, /mesh redirects
//     there), Modules (/modules), Results (/results), Simulation Tracker (/tracker), HPC (/hpc),
//     then Knowledge (/knowledge) beside the Tutorials and Assistant buttons, and the theme toggle in its footer. The link of the current route has class "active";
//     Home is only active on exactly "/".
//   - Home (/) shows the app icon, "QuDeS" and its spelled-out name, then
//     shortcut cards to Schematic, Design, Simulate, Results and HPC, each with a one-line
//     description. It makes no API calls (no connection badge / versions).
//   - The router has no catch-all: an unknown URL keeps the sidebar and shows
//     an empty content area (no page, no error).
import { expect, test } from '@playwright/test'
import { mockHpc } from './pages-helpers.js'

const nav = (page) => page.getByRole('navigation', { name: 'Main navigation' })
// the sidebar's page links in order: the pages in workflow order, then Knowledge among the Help entries (Tutorials
// and Assistant there are buttons that open a panel, not links)
const LINKS = ['Home', 'Schematic', 'Design', 'GDS 4 Fab', 'Simulate', 'Modules', 'Results', 'Simulation Tracker', 'HPC', 'Knowledge']

test.describe('Home page', () => {
  test('the shortcut cards link to Schematic, Design, Simulate, Results and HPC', async ({ page }) => {
    await mockHpc(page)
    await page.goto('/')
    const grid = page.locator('.shortcut-grid')
    await expect(grid.getByRole('link')).toHaveCount(5)
    await expect(grid.locator('.shortcut-label')).toHaveText(['Schematic', 'Design', 'Simulate', 'Results', 'HPC'])
    await expect(grid.locator('.shortcut-text')).toHaveCount(5) // a one-line description on each card
    await expect(grid.getByRole('link', { name: 'Schematic' })).toHaveAttribute('href', '/schematic')
    await expect(grid.getByRole('link', { name: 'Simulate' })).toHaveAttribute('href', '/simulate')
    await expect(grid.getByRole('link', { name: 'Results' })).toHaveAttribute('href', '/results')
    await expect(grid.getByRole('link', { name: 'HPC' })).toHaveAttribute('href', '/hpc')
    await grid.getByRole('link', { name: 'Results' }).click()
    await expect(page).toHaveURL(/\/results$/)
    await expect(page.getByRole('heading', { name: 'Results', level: 1 })).toBeVisible()
  })
})

test.describe('backend offline', () => {
  test('with the API unreachable Home still renders (it makes no API calls) and the shell works', async ({ page }) => {
    await page.route('**/api/health', (route) => route.abort('connectionrefused'))
    await page.route('**/api/info', (route) => route.abort('connectionrefused'))
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'QuDeS', level: 1 })).toBeVisible()
    await expect(page.locator('.status-line')).toHaveCount(0)
    await expect(nav(page).getByRole('link', { name: 'Results' })).toBeVisible()
  })

})

test.describe('main navigation', () => {
  test('the sidebar has the brand and the page links in order', async ({ page }) => {
    await page.goto('/')
    await expect(nav(page).getByText('QuDeS')).toBeVisible()
    await expect(nav(page).getByRole('link')).toHaveText(LINKS)
    await expect(nav(page).getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/')
    await expect(nav(page).getByRole('link', { name: 'Simulate' })).toHaveAttribute('href', '/simulate')
    await expect(nav(page).getByRole('link', { name: 'HPC' })).toHaveAttribute('href', '/hpc')
    await expect(nav(page).getByRole('link', { name: 'Modules' })).toHaveAttribute('href', '/modules')
    await expect(nav(page).getByRole('link', { name: 'Simulation Tracker' })).toHaveAttribute('href', '/tracker')
    await expect(nav(page).getByRole('link', { name: 'Knowledge' })).toHaveAttribute('href', '/knowledge')
    await expect(nav(page).getByRole('button', { name: /mode/ })).toBeVisible() // theme toggle lives in the footer
  })

  test('clicking each link opens its page and highlights only that link', async ({ page }) => {
    await mockHpc(page)
    await page.goto('/')
    const pages = [
      ['Schematic', /\/schematic$/, 'Schematic'],
      ['Design', /\/design$/, 'Design'],
      ['GDS 4 Fab', /\/gds4fab$/, 'GDS 4 Fab'],
      ['Simulate', /\/simulate$/, 'Simulate'],
      ['Results', /\/results$/, 'Results'],
      ['HPC', /\/hpc$/, 'HPC'],
      ['Home', /\/$/, 'QuDeS'],
    ]
    await expect(nav(page).getByRole('link', { name: 'Home' })).toHaveClass(/active/)
    for (const [link, url, heading] of pages) {
      await nav(page).getByRole('link', { name: link }).click()
      await expect(page).toHaveURL(url)
      await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible()
      for (const other of ['Home', 'Schematic', 'Design', 'GDS 4 Fab', 'Simulate', 'Results', 'HPC']) {
        const l = nav(page).getByRole('link', { name: other })
        if (other === link) await expect(l).toHaveClass(/active/)
        else await expect(l).not.toHaveClass(/active/)
      }
    }
  })

  test('navigating is client-side: the page is not reloaded', async ({ page }) => {
    await page.goto('/')
    await page.evaluate(() => { window.__marker = 'still-here' })
    await nav(page).getByRole('link', { name: 'Results' }).click()
    await expect(page).toHaveURL(/\/results$/)
    expect(await page.evaluate(() => window.__marker)).toBe('still-here')
  })

  test('browser back and forward follow the visited pages', async ({ page }) => {
    await page.goto('/')
    await nav(page).getByRole('link', { name: 'Results' }).click()
    await expect(page).toHaveURL(/\/results$/)
    await page.goBack()
    await expect(page).toHaveURL(/\/$/)
    await expect(nav(page).getByRole('link', { name: 'Home' })).toHaveClass(/active/)
    await page.goForward()
    await expect(nav(page).getByRole('link', { name: 'Results' })).toHaveClass(/active/)
  })

  test('deep links open the right page directly with the right link active', async ({ page }) => {
    await page.goto('/results')
    await expect(page.getByRole('heading', { name: 'Results', level: 1 })).toBeVisible()
    await expect(nav(page).getByRole('link', { name: 'Results' })).toHaveClass(/active/)
    await expect(nav(page).getByRole('link', { name: 'Home' })).not.toHaveClass(/active/)
  })

  test('Mesh is a subtab of Simulate: /mesh opens /simulate/mesh with the Simulate link active', async ({ page }) => {
    await page.goto('/mesh')
    await expect(page).toHaveURL(/\/simulate\/mesh$/)
    await expect(nav(page).getByRole('link', { name: 'Simulate' })).toHaveClass(/active/)
    await expect(nav(page).getByRole('link', { name: 'Home' })).not.toHaveClass(/active/)
  })

  test('the HPC page is loaded lazily on first visit', async ({ page }) => {
    await mockHpc(page)
    await page.goto('/')
    await nav(page).getByRole('link', { name: 'HPC' }).click()
    await expect(page.getByRole('heading', { name: 'HPC', level: 1 })).toBeVisible()
  })
})

test.describe('sidebar and command palette', () => {
  test('the sidebar folds to a rail, and the choice survives a reload', async ({ page }) => {
    await page.goto('/')
    await expect(nav(page)).toHaveClass(/is-wide/)
    await nav(page).getByRole('button', { name: 'Collapse sidebar' }).click()
    await expect(nav(page)).toHaveClass(/is-rail/)
    await page.reload()
    await expect(nav(page)).toHaveClass(/is-rail/)
    await nav(page).getByRole('button', { name: 'Expand sidebar' }).click()
    await expect(nav(page)).toHaveClass(/is-wide/)
  })

  test('Search opens the command palette, which goes to the page picked', async ({ page }) => {
    await page.goto('/')
    await nav(page).getByRole('button', { name: /Search/ }).click()
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await expect(palette).toBeVisible()
    await palette.getByRole('combobox').fill('simulation tracker')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/tracker$/)
    await expect(palette).toBeHidden()
  })

  test('Ctrl+K opens the command palette and Escape closes it', async ({ page }) => {
    await page.goto('/')
    await page.keyboard.press('Control+k')
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeHidden()
  })
})

test.describe('unknown routes', () => {
  test('an unknown URL keeps the sidebar, shows no page and highlights no link', async ({ page }) => {
    await page.goto('/no/such/page')
    await expect(nav(page).getByRole('link')).toHaveText(LINKS)
    await expect(page.locator('main.app-content')).toBeEmpty()
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0)
    await expect(nav(page).locator('a.active')).toHaveCount(0)
  })

  test('from an unknown URL the sidebar links still work', async ({ page }) => {
    await page.goto('/nonsense')
    await nav(page).getByRole('link', { name: 'Home' }).click()
    await expect(page.getByRole('heading', { name: 'QuDeS', level: 1 })).toBeVisible()
  })
})
