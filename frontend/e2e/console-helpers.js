// Console watching for the page specs (not a spec itself: no .spec.js suffix).
//
// watchConsole(page) collects every console error and uncaught page error from the moment it is called; a spec
// checks the list at the end with expectNoConsoleErrors(errors). `allow` takes regular expressions for errors a spec
// provokes on purpose (a mocked 500, a refused rule deck): those are dropped, anything else fails the test.
import { expect } from '@playwright/test'

export function watchConsole(page) {
  const errors = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
  return errors
}

export function expectNoConsoleErrors(errors, allow = []) {
  const left = errors.filter((e) => !allow.some((re) => re.test(e)))
  expect(left, 'console errors').toEqual([])
}
