// HPC page: copy and paste in the terminal (real xterm.js in Chromium; the
// login and its WebSocket are faked by mockHpc, see hpc-login.spec.js).
//
// Rules (src/hpc/terminalKeys.js)
//   - Ctrl+V pastes the computer's clipboard into the shell: the text arrives
//     as "input" (line breaks as \r), NOT the control character ^V (\x16).
//   - Ctrl+C with text selected in the terminal copies it to the clipboard and
//     is not sent to the shell. With nothing selected it is the interrupt, ^C
//     (\x03), as in any terminal.
import { expect, test } from '@playwright/test'
import { mockHpc } from './pages-helpers.js'

test.use({ permissions: ['clipboard-read', 'clipboard-write'] })

async function openTerminal(page, banner) {
  const ctl = await mockHpc(page)
  ctl.banner = banner
  await page.goto('/hpc')
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue('login.cluster.edu')
  ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
  await page.getByRole('button', { name: 'Terminal' }).click()
  await expect(page.locator('.xterm-rows')).toContainText(banner.split('\r')[0])
  await page.locator('.xterm-helper-textarea').focus()
  return ctl
}
const typed = (ctl) => ctl.socketMessages.filter((m) => m.type === 'input').map((m) => m.data).join('')
const clip = (page) => page.evaluate(() => navigator.clipboard.readText())

test('Ctrl+V pastes the clipboard into the shell (not ^V)', async ({ page }) => {
  const ctl = await openTerminal(page, 'Welcome to the cluster\r\n$ ')
  await page.evaluate(() => navigator.clipboard.writeText('squeue -u alice'))
  await page.keyboard.press('Control+V')
  await expect.poll(() => typed(ctl)).toBe('squeue -u alice')
  expect(typed(ctl)).not.toContain('\x16')
})

test('a multi-line paste arrives as separate lines (\\r), and Ctrl+Shift+V pastes too', async ({ page }) => {
  const ctl = await openTerminal(page, 'Welcome to the cluster\r\n$ ')
  await page.evaluate(() => navigator.clipboard.writeText('cd /scratch\nls'))
  await page.keyboard.press('Control+Shift+V')
  await expect.poll(() => typed(ctl)).toBe('cd /scratch\rls')
})

test('Ctrl+C with a selection copies it and does not interrupt; without one it sends ^C', async ({ page }) => {
  const ctl = await openTerminal(page, 'Welcome to the cluster\r\n$ ')
  await page.evaluate(() => navigator.clipboard.writeText('old clipboard'))
  const row = await page.locator('.xterm-rows > div').first().boundingBox()
  await page.mouse.dblclick(row.x + 20, row.y + row.height / 2) // xterm selects the word under the cursor ("Welcome")
  await page.keyboard.press('Control+C')
  await expect.poll(() => clip(page)).toBe('Welcome')
  expect(typed(ctl)).toBe('') // no ^C reached the shell
  // Click to clear the selection: now Ctrl+C is the interrupt again.
  await page.locator('.xterm-screen').click({ position: { x: 300, y: 150 } })
  await page.keyboard.press('Control+C')
  await expect.poll(() => typed(ctl)).toBe('\x03')
  expect(await clip(page)).toBe('Welcome') // unchanged
})

test('other Ctrl keys still reach the shell (Ctrl+D)', async ({ page }) => {
  const ctl = await openTerminal(page, 'Welcome to the cluster\r\n$ ')
  await page.keyboard.press('Control+D')
  await expect.poll(() => typed(ctl)).toBe('\x04')
})
