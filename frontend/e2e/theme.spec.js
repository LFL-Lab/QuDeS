// Light / dark theme (ThemeToggle in the sidebar footer, hooks/useTheme.js).
//
// Rules
//   - The toggle is a button labeled "Switch to dark mode" while the theme is
//     light (visible text "Dark mode") and "Switch to light mode" ("Light
//     mode") while dark.
//   - The theme is the data-theme attribute on <html>; index.css switches its
//     color variables on it.
//   - First visit: the theme follows the OS (prefers-color-scheme). Once the
//     user has toggled, the choice wins over the OS setting on every later load,
//     on every page. The mode lives in qudes.appearance.v1; "theme" mirrors the
//     scheme shown.
import { expect, test } from '@playwright/test'

const html = (page) => page.locator('html')
const toggle = (page) => page.getByRole('button', { name: /Switch to (dark|light) mode/ })
const bg = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor)

test.describe('follows the OS on the first visit', () => {
  test('a light OS gives the light theme with a "Switch to dark mode" button', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/')
    await expect(html(page)).toHaveAttribute('data-theme', 'light')
    await expect(toggle(page)).toHaveAttribute('aria-label', 'Switch to dark mode')
    await expect(toggle(page)).toHaveText('Dark mode')
  })

  test('a dark OS gives the dark theme with a "Switch to light mode" button', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto('/')
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
    await expect(toggle(page)).toHaveAttribute('aria-label', 'Switch to light mode')
    await expect(toggle(page)).toHaveText('Light mode')
  })
})

test.describe('toggling', () => {
  test('clicking switches light -> dark -> light and changes the page background', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/')
    const light = await bg(page)
    await toggle(page).click()
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
    await expect(toggle(page)).toHaveText('Light mode')
    const dark = await bg(page)
    expect(dark).not.toBe(light)
    await toggle(page).click()
    await expect(html(page)).toHaveAttribute('data-theme', 'light')
    expect(await bg(page)).toBe(light)
  })

  test('the choice survives a reload and beats the OS preference', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/')
    await toggle(page).click() // -> dark, against the OS
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
    await page.reload()
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
    await expect(toggle(page)).toHaveText('Light mode')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.reload()
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  })

  test('an explicit light choice stays light on a dark OS', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto('/')
    await toggle(page).click() // -> light
    await expect(html(page)).toHaveAttribute('data-theme', 'light')
    await page.reload()
    await expect(html(page)).toHaveAttribute('data-theme', 'light')
  })

  test('the theme carries over to the other pages', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/')
    await toggle(page).click()
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Results' }).click()
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
    await page.goto('/results')
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
  })

  test('the toggle is a keyboard-operable button with a tooltip', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/')
    await expect(toggle(page)).toHaveAttribute('title', 'Switch to dark mode')
    await toggle(page).focus()
    await page.keyboard.press('Enter')
    await expect(html(page)).toHaveAttribute('data-theme', 'dark')
    await expect(toggle(page)).toHaveAttribute('title', 'Switch to light mode')
  })
})
