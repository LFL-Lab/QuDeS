import '@testing-library/jest-dom/vitest'

// jsdom doesn't implement matchMedia - useTheme uses it for the OS dark-mode default.
if (!window.matchMedia) {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })
}

// jsdom doesn't implement scrollIntoView (Design.jsx keeps the selected component visible in the list).
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

// findBy* / waitFor give up after 1 s by default. On a loaded machine (the backend and e2e suites running alongside)
// a fetch-then-render chain can take longer, which failed tests at random; 5 s only delays a test that fails anyway.
import { configure } from '@testing-library/react'
configure({ asyncUtilTimeout: 5000 })

// the Design tab keeps its last build while the app is open (state/layoutBuildCache.js): each test starts without one
import { beforeEach } from 'vitest'
import { forgetBuild } from './src/state/layoutBuildCache.js'
beforeEach(() => forgetBuild())
