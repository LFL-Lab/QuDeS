// HPC page (/hpc), part 1: the SSH login card, the login prompts, the
// terminal and the LAN-access restriction.
//
// !! There is no cluster in the test environment. Every /api/hpc/* call and the
// !! login/terminal WebSocket (/api/hpc/terminal) are faked by mockHpc() in
// !! pages-helpers.js; nothing ever reaches a real host.
//
// How the login works
//   - One SSH login per cluster lives in the backend. While nothing is logged
//     in, the card shows the login form ("Connect to host"): Host (a list of
//     the site's clusters and the hosts used before, plus "New host…" with a
//     box to type one), Port, User, Password and an optional Private key
//     path. Host/port default from the site config (GET /hpc/config: here
//     login.cluster.edu:2222) unless the user saved their own; the settings
//     (never the password) are kept in localStorage (qudes.hpc.settings.v1).
//   - Connect needs a host and a user (title "Fill in the host and user"
//     otherwise). It POSTs /hpc/connect {host, port, user, key_path, password}
//     (password null when blank) and the password box is cleared right away:
//     it is used for that login only, never stored.
//   - The login STATE arrives over the WebSocket, not the POST answer:
//     {type:'status', state: connected | connecting | auth | error |
//     disconnected, host, message}. A live login (connecting, auth,
//     connected) is listed above the form, which closes: "Connecting… to
//     <host>" / "Waiting for your answer for the login to <host>" with Cancel, or
//     "Connected to <host>" with Disconnect and "Terminal on <host>"; the
//     "Connect to host" button opens the form again for another cluster.
//     Logging out, canceling or a failed login (error, disconnected) drops
//     the login from the list and the form comes back; an error's message
//     shows below the form's buttons. There is no "Disconnected" text.
//   - The questions of the SSH connection (unknown host key, key passphrase) arrive as
//     {type:'prompt', title, instructions, prompts:[{text, echo}]} and are
//     answered in a dialog on the page; the answers / cancel go back over the
//     socket. A prompt without fields is auto-answered with no answers.
//   - REST failures are shown in a red banner without the HTTP status code.
//   - Terminal: "Terminal" opens an xterm on the same login (output and
//     keystrokes over the socket); it closes with the login.
//   - Every /hpc endpoint (and the socket) refuses clients that are not on the
//     backend computer (403 "HPC access is only available from this
//     computer."), which the page shows in the banner.
import { expect, test } from '@playwright/test'
import { mockHpc } from './pages-helpers.js'

const host = (page) => page.getByLabel('Host', { exact: true })
const port = (page) => page.getByLabel('Port', { exact: true })
const user = (page) => page.getByLabel('User', { exact: true })
const password = (page) => page.getByLabel('Password', { exact: true })
const key = (page) => page.getByLabel('Private key (optional)')
const connectBtn = (page) => page.getByRole('button', { name: 'Connect', exact: true })
const newHost = (page) => page.getByLabel('New host', { exact: true })
const conn = (page) => page.getByRole('status')
const form = (page) => page.getByRole('group', { name: 'Connect to host' })
const terminalBtn = (page, h = 'login.cluster.edu') => page.getByRole('button', { name: `Terminal on ${h}` })
const banner = (page) => page.locator('.banner-error')

// Logged out (nothing logged in, or the login canceled / refused): no login is listed and the login form is back.
async function expectLoggedOut(page) {
  await expect(form(page)).toBeVisible()
  await expect(conn(page)).toHaveCount(0)
  await expect(page.getByText('Disconnected')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Terminal on / })).toHaveCount(0)
}

async function openHpc(page, opts) {
  const ctl = await mockHpc(page, opts)
  await page.goto('/hpc')
  await expect(page.getByRole('heading', { name: 'HPC', level: 1 })).toBeVisible()
  await expect(host(page)).toHaveValue('login.cluster.edu') // site config applied
  return ctl
}

async function login(page, _ctl) {
  await user(page).fill('alice')
  await connectBtn(page).click()
  await expect(conn(page)).toContainText('Connected to login.cluster.edu')
}

test.describe('the login form', () => {
  test('host and port default from the site config, user and password are empty, and it starts logged out', async ({ page }) => {
    await openHpc(page)
    await expect(port(page)).toHaveValue('2222')
    await expect(user(page)).toHaveValue('')
    await expect(password(page)).toHaveValue('')
    await expect(key(page)).toHaveAttribute('placeholder', '~/.ssh/id_ed25519')
    await expectLoggedOut(page)
    await expect(page.getByText('The password is used for this login only - never stored.')).toBeVisible()
  })

  test('Connect needs a host and a user', async ({ page }) => {
    await openHpc(page)
    await expect(connectBtn(page)).toBeDisabled()
    await expect(connectBtn(page)).toHaveAttribute('title', 'Fill in the host and user')
    await user(page).fill('alice')
    await expect(connectBtn(page)).toBeEnabled()
    await expect(connectBtn(page)).toHaveAttribute('title', 'Log in')
    await host(page).selectOption({ label: 'New host…' })
    await newHost(page).fill('other.edu')
    await expect(connectBtn(page)).toBeEnabled()
    await user(page).fill('')
    await expect(connectBtn(page)).toBeDisabled()
    // no host: see 'the page still renders when the site config is refused' (no site host to start from)
  })

  test('the password box can be shown and hidden', async ({ page }) => {
    await openHpc(page)
    await expect(password(page)).toHaveAttribute('type', 'password')
    await page.getByRole('button', { name: 'Show password' }).click()
    await expect(password(page)).toHaveAttribute('type', 'text')
    await page.getByRole('button', { name: 'Hide password' }).click()
    await expect(password(page)).toHaveAttribute('type', 'password')
  })

  test('host, port, user and key are remembered across a reload, the password is not', async ({ page }) => {
    await openHpc(page)
    await host(page).selectOption({ label: 'New host…' })
    await newHost(page).fill('my.cluster.org')
    await port(page).fill('2200')
    await user(page).fill('bob')
    await key(page).fill('~/.ssh/mykey')
    await password(page).fill('secret')
    await page.reload()
    await expect(host(page)).toHaveValue('my.cluster.org')
    await expect(port(page)).toHaveValue('2200')
    await expect(user(page)).toHaveValue('bob')
    await expect(key(page)).toHaveValue('~/.ssh/mykey')
    await expect(password(page)).toHaveValue('')
    expect(await page.evaluate(() => localStorage.getItem('qudes.hpc.settings.v1'))).not.toContain('secret')
  })
})

test.describe('connecting', () => {
  test('Connect posts the trimmed host/user, numeric port, key and password, then shows Connected', async ({ page }) => {
    const ctl = await openHpc(page)
    await host(page).selectOption({ label: 'New host…' })
    await newHost(page).fill('  login.cluster.edu ')
    await user(page).fill(' alice ')
    await key(page).fill('~/.ssh/id_x')
    await password(page).fill('pw123')
    await connectBtn(page).click()
    await expect(conn(page)).toHaveText('Connected to login.cluster.edu')
    expect(ctl.calls('/connect')[0].body).toEqual({
      host: 'login.cluster.edu', port: 2222, user: 'alice', key_path: '~/.ssh/id_x', password: 'pw123',
    })
  })

  test('a blank password is sent as null (key login)', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    expect(ctl.calls('/connect')[0].body.password).toBeNull()
  })

  test('once connected the login is listed with Disconnect and Terminal, and the form closes', async ({ page }) => {
    const ctl = await openHpc(page)
    await password(page).fill('pw')
    await login(page, ctl)
    await expect(form(page)).toHaveCount(0)
    for (const input of [host(page), port(page), user(page), password(page), key(page)]) await expect(input).toHaveCount(0)
    await expect(connectBtn(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Disconnect from login.cluster.edu' })).toHaveText('Disconnect')
    await expect(terminalBtn(page)).toBeEnabled()
    await page.getByRole('button', { name: 'Connect to host' }).click() // the form again, for another cluster
    await expect(form(page)).toBeVisible()
    await expect(password(page)).toHaveValue('') // cleared after use
  })

  test('Disconnect posts to the backend and brings the login form back', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await page.getByRole('button', { name: 'Disconnect from login.cluster.edu' }).click()
    await expectLoggedOut(page)
    expect(ctl.calls('/disconnect')).toHaveLength(1)
    await expect(host(page)).toBeEnabled()
  })

  test('a refused login shows the reason in the banner without the status code', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.connectError = 'Authentication failed'
    await user(page).fill('alice')
    await connectBtn(page).click()
    await expect(banner(page)).toHaveText('Authentication failed')
    await expectLoggedOut(page)
    await expect(connectBtn(page)).toBeEnabled() // can retry
  })

  test('an error status from the login shows its message under the buttons', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setStatus({ state: 'error', message: 'Connection timed out' })
    await expect(form(page).locator('.shape-error')).toHaveText('Connection timed out')
    await expectLoggedOut(page)
  })

  test('a login in progress is listed with Cancel; canceling brings the login form back', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setStatus({ state: 'connecting' })
    await expect(conn(page)).toHaveText('Connecting… to login.cluster.edu')
    await expect(form(page)).toHaveCount(0)
    const cancel = page.getByRole('button', { name: 'Disconnect from login.cluster.edu' })
    await expect(cancel).toHaveText('Cancel')
    await cancel.click()
    await expectLoggedOut(page)
    expect(ctl.calls('/disconnect')).toHaveLength(1)
  })

  test('the reference card for the site cluster shows only when logged in to the site host', async ({ page }) => {
    const { HPC_SITE_WITH_RESOURCES } = await import('./pages-helpers.js')
    const ctl = await openHpc(page, { site: HPC_SITE_WITH_RESOURCES })
    await expect(page.getByText('Cluster specs')).toHaveCount(0)
    ctl.setStatus({ state: 'connected', host: 'elsewhere.edu' })
    await expect(conn(page)).toContainText('Connected to elsewhere.edu')
    await expect(page.getByText('Cluster specs')).toHaveCount(0)
    ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
    await expect(page.getByText('Cluster specs')).toBeVisible()
  })
})

test.describe('login questions', () => {
  test('a host-key question is answered in a dialog and the answers go back over the socket', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setStatus({ state: 'auth' })
    await expect(conn(page)).toContainText('Waiting for your answer for the login')
    ctl.pushPrompt({
      title: 'Unknown host', instructions: 'Check the fingerprint before you continue.',
      prompts: [{ text: 'Continue connecting (yes/no)? ', echo: true }],
    })
    const dialog = page.getByRole('dialog', { name: 'Unknown host' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('Check the fingerprint before you continue.')
    await dialog.getByLabel('Continue connecting (yes/no)?').fill('yes')
    await dialog.getByRole('button', { name: 'Send' }).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => ctl.socketMessages.find((m) => m.type === 'answers')).toEqual({ type: 'answers', answers: ['yes'] })
  })

  test('a hidden-echo prompt (a key passphrase) uses a password box and Enter sends it', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setStatus({ state: 'auth' })
    ctl.pushPrompt({ title: 'Key passphrase', prompts: [{ text: 'Passphrase for id_ed25519: ', echo: false }] })
    const dialog = page.getByRole('dialog', { name: 'Key passphrase' })
    const box = dialog.getByLabel('Passphrase for id_ed25519:')
    await expect(box).toHaveAttribute('type', 'password')
    await box.fill('424242')
    await box.press('Enter')
    await expect.poll(() => ctl.socketMessages.find((m) => m.type === 'answers')?.answers).toEqual(['424242'])
  })

  test('canceling the prompt sends a cancel and closes the dialog', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setStatus({ state: 'auth' })
    ctl.pushPrompt({ title: 'Unknown host', prompts: [{ text: 'Accept: ', echo: true }] })
    await page.getByRole('button', { name: 'Cancel the login' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect.poll(() => ctl.socketMessages.some((m) => m.type === 'cancel')).toBe(true)
  })

  test('a prompt with no fields is answered automatically with no answers and shows no dialog', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.pushPrompt({ title: 'Banner', instructions: 'Welcome', prompts: [] })
    await expect.poll(() => ctl.socketMessages.find((m) => m.type === 'answers')).toEqual({ type: 'answers', answers: [] })
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  test('the dialog goes away when the login moves on (status is no longer auth)', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setStatus({ state: 'auth' })
    ctl.pushPrompt({ title: 'Unknown host', prompts: [{ text: 'Accept: ', echo: true }] })
    await expect(page.getByRole('dialog')).toBeVisible()
    ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })
})

test.describe('terminal', () => {
  test('Terminal opens a shell on the login, shows its output and sends keystrokes; Close terminal hides it', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.banner = 'Welcome to the cluster\r\n$ '
    await login(page, ctl)
    const btn = terminalBtn(page)
    await expect(btn).toHaveAttribute('aria-pressed', 'false')
    await expect(btn).toHaveText('Terminal')
    await btn.click()
    await expect(btn).toHaveAttribute('aria-pressed', 'true')
    await expect(btn).toHaveText('Close terminal')
    await expect(page.locator('.hpc-terminal')).toBeVisible()
    await expect(page.locator('.xterm-rows')).toContainText('Welcome to the cluster')
    await page.locator('.xterm-helper-textarea').focus()
    await page.keyboard.type('ls')
    await expect.poll(() => ctl.socketMessages.filter((m) => m.type === 'input').map((m) => m.data).join('')).toBe('ls')
    expect(ctl.socketMessages.some((m) => m.type === 'resize' && m.cols > 0 && m.rows > 0)).toBe(true)
    await btn.click()
    await expect(page.locator('.hpc-terminal')).toHaveCount(0)
  })

  test('the terminal closes with the login', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await terminalBtn(page).click()
    await expect(page.locator('.hpc-terminal')).toBeVisible()
    ctl.setStatus({ state: 'disconnected' })
    await expect(page.locator('.hpc-terminal')).toHaveCount(0)
    await expectLoggedOut(page)
  })
})

test.describe('access from another computer (LAN clients)', () => {
  test('a refused connect shows the "only available from this computer" message', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.forbidden = true
    await user(page).fill('alice')
    await connectBtn(page).click()
    await expect(banner(page)).toHaveText('HPC access is only available from this computer.')
    await expectLoggedOut(page)
  })

  test('the jobs refresh is refused the same way', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    ctl.forbidden = true
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(banner(page)).toHaveText('HPC access is only available from this computer.')
  })

  test('the page still renders when the site config is refused (free-text partition, default remote folder)', async ({ page }) => {
    const ctl = await mockHpc(page)
    ctl.forbidden = true
    await page.goto('/hpc')
    await expect(page.getByRole('heading', { name: 'HPC', level: 1 })).toBeVisible()
    await expect(host(page)).toHaveValue('__new__') // no site cluster: "New host…", with an empty box to type one
    await expect(newHost(page)).toHaveValue('')
    await expect(page.getByLabel('Partition')).toHaveValue('')
    await expect(page.getByRole('combobox', { name: 'Partition' })).toHaveCount(0) // no site partitions: a text box
    await expect(connectBtn(page)).toBeDisabled()
    await user(page).fill('alice')
    await expect(connectBtn(page)).toBeDisabled() // a user but no host
    await expect(connectBtn(page)).toHaveAttribute('title', 'Fill in the host and user')
    await newHost(page).fill('other.edu')
    await expect(connectBtn(page)).toBeEnabled()
  })
})
