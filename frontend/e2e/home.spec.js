// Home page -> Simulate page navigation.
//
// !! MUST RUN AGAINST A SEPARATE DEV INSTANCE (its own FastAPI backend + Vite
// !! on :5174), never the app you are using: the e2e specs share one live
// !! backend, and the simulate-*.spec.js specs load a design into it, replacing the
// !! loaded design and its session. See e2e/helpers.js.
import { expect, test } from '@playwright/test'

test('home shows the icon and name, and links to the pages', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'QuDeS', level: 1 })).toBeVisible()
  await expect(page.locator('.home-fullname')).toHaveText('Quantum Device Design & Simulation')
  await expect(page.locator('img.home-logo')).toBeVisible()
  await expect(page.locator('.status-line')).toHaveCount(0) // Home shows no connection badge or version list

  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  for (const label of ['Home', 'Schematic', 'Design', 'Simulate', 'Results', 'HPC']) {
    await expect(nav.getByRole('link', { name: label })).toBeVisible()
  }
  for (const label of ['Schematic', 'Design', 'Simulate', 'Results', 'HPC']) {
    await expect(page.locator('.shortcut-grid').getByRole('link', { name: label })).toBeVisible()
  }
})

test('the Simulate shortcut opens the Simulate page', async ({ page }) => {
  await page.goto('/')
  await page.locator('.shortcut-grid').getByRole('link', { name: 'Simulate' }).click()
  await expect(page).toHaveURL(/\/simulate$/)
  await expect(page.getByRole('heading', { name: 'Simulate', level: 1 })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Import Python file' }).first()).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Simulate' }))
    .toHaveClass(/active/)
})
