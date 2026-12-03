import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildRegistry } from '../registry.js'
import { TutorialsProvider, useTutorials } from '../TutorialsContext.jsx'
import TourRunner from './TourRunner.jsx'

// The guided tour: a card + highlight for the current step; the step finishes when the user does it
// (here: real clicks on the page), Next / Back / Skip / Exit work, the tour can send the user to the
// step's page, checks `requires` first, and finishing marks the tutorial completed.
const step = (over) => ({ id: 's', title: 'Step', text: 'Text.', settle: 0, ...over })
const REG = buildRegistry([
  {
    id: 'sec',
    title: 'Sec',
    tutorials: [
      {
        id: 'two-clicks',
        title: 'Two clicks',
        summary: 'Click A then B.',
        level: 'beginner',
        minutes: 1,
        questions: ['q'],
        related: ['next-one'],
        steps: [
          step({ id: 'a', title: 'Click A', text: 'Click **A**.', target: '#a' }),
          step({ id: 'b', title: 'Click B', text: 'Click B.', target: '#b' }),
        ],
      },
      {
        id: 'next-one',
        title: 'Next one',
        summary: 'S',
        level: 'beginner',
        minutes: 1,
        questions: ['q'],
        steps: [step({ id: 'only', title: 'Look', text: 'Just look.' })],
      },
      {
        id: 'other-page',
        title: 'Other page',
        summary: 'S',
        level: 'beginner',
        minutes: 1,
        questions: ['q'],
        steps: [step({ id: 'go', title: 'On the other page', text: 'Here.', route: '/other', target: '#o', done: { appear: '#o' } })],
      },
      {
        id: 'needs-state',
        title: 'Needs state',
        summary: 'S',
        level: 'beginner',
        minutes: 1,
        questions: ['q'],
        requires: [{ check: { appear: '#ready' }, message: 'Get **ready** first.', tutorial: 'next-one' }],
        steps: [step({ id: 'x', title: 'X', text: 'X.' })],
      },
    ],
  },
])

let api
function Probe() {
  api = useTutorials()
  return null
}
function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>
}
function renderTour(initial = '/', catalog = { registry: REG }) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <TutorialsProvider {...catalog}>
        <Probe />
        <Where />
        <Routes>
          <Route path="/" element={<><button id="a">A</button><button id="b">B</button></>} />
          <Route path="/other" element={<button id="o">O</button>} />
        </Routes>
        <TourRunner />
      </TutorialsProvider>
    </MemoryRouter>,
  )
}
const start = (id, index) => act(() => api.startTour(id, index))
const waitStep = (title) => screen.findByRole('heading', { name: title }, { timeout: 3000 })

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('TourRunner', () => {
  it('shows nothing until a tour starts, then the first step with a highlight', async () => {
    renderTour()
    expect(screen.queryByRole('dialog')).toBeNull()
    start('two-clicks')
    expect(await waitStep('Click A')).toBeInTheDocument()
    expect(screen.getByText('Step 1 of 2')).toBeInTheDocument()
    expect(await screen.findByTestId('tour-ring')).toBeInTheDocument()
  })

  it('moves on when the user clicks the highlighted element, and completes after the last step', async () => {
    renderTour()
    start('two-clicks')
    await waitStep('Click A')
    fireEvent.click(document.getElementById('a'))
    await waitStep('Click B')
    fireEvent.click(document.getElementById('b'))
    expect(await screen.findByText('Tutorial complete', {}, { timeout: 3000 })).toBeInTheDocument()
    expect(api.completed.has('two-clicks')).toBe(true)
  })

  it('a click somewhere else does not complete the step', async () => {
    renderTour()
    start('two-clicks')
    await waitStep('Click A')
    fireEvent.click(document.getElementById('b'))
    await new Promise((r) => setTimeout(r, 400))
    expect(screen.getByRole('heading', { name: 'Click A' })).toBeInTheDocument()
  })

  it('Skip jumps over a step, Back returns, and Back is disabled on the first step', async () => {
    renderTour()
    start('two-clicks')
    await waitStep('Click A')
    expect(screen.getByRole('button', { name: 'Previous step' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Skip/ }))
    await waitStep('Click B')
    fireEvent.click(screen.getByRole('button', { name: 'Previous step' }))
    await waitStep('Click A')
  })

  it('a step without a target finishes with the Next button', async () => {
    renderTour()
    start('next-one')
    await waitStep('Look')
    fireEvent.click(screen.getByRole('button', { name: /Finish/ }))
    expect(await screen.findByText('Tutorial complete', {}, { timeout: 3000 })).toBeInTheDocument()
  })

  it('offers the next tutorial after finishing', async () => {
    renderTour()
    start('two-clicks')
    await waitStep('Click A')
    fireEvent.click(screen.getByRole('button', { name: /Skip/ }))
    await waitStep('Click B')
    fireEvent.click(screen.getByRole('button', { name: /Skip/ }))
    await screen.findByText('Tutorial complete', {}, { timeout: 3000 })
    fireEvent.click(screen.getByRole('button', { name: /Start next/ }))
    await waitStep('Look')
  })

  it('Exit ends the tour and opens that tutorial in the panel', async () => {
    renderTour()
    start('two-clicks')
    await waitStep('Click A')
    fireEvent.click(screen.getByRole('button', { name: 'Exit tutorial' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.tour).toBeNull()
    expect(api.view).toEqual({ id: 'two-clicks' })
    expect(api.panelOpen).toBe(true)
  })

  it('takes the user to the page of a step', async () => {
    renderTour('/')
    start('other-page')
    await waitStep('On the other page')
    expect(screen.getByTestId('where')).toHaveTextContent('/other')
  })

  it('checks `requires` first and lets the user continue anyway', async () => {
    renderTour()
    start('needs-state')
    expect(await screen.findByRole('heading', { name: 'Before you start' }, { timeout: 3000 })).toBeInTheDocument()
    expect(screen.getByText('ready')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    await waitStep('X')
  })

  it('starts straight away when the required state is present', async () => {
    document.body.insertAdjacentHTML('beforeend', '<i id="ready"></i>')
    renderTour()
    start('needs-state')
    await waitStep('X')
    document.getElementById('ready').remove()
  })

  it('resumes a tour in progress after a reload', async () => {
    sessionStorage.setItem('tutorials.active', JSON.stringify({ id: 'two-clicks', index: 1 }))
    renderTour()
    await waitStep('Click B')
  })

  it('starts a tutorial from a ?tutorial= link', async () => {
    renderTour('/?tutorial=next-one')
    await waitStep('Look')
  })
})

// The app loads the catalog only when something needs it (TutorialsProvider's `load`).
describe('TourRunner with a catalog loaded on demand', () => {
  const lazily = () => {
    const load = vi.fn(() => Promise.resolve(REG))
    return { load, catalog: { load } }
  }

  it('does not load the catalog at start, and loads it once when a tour starts', async () => {
    const { load, catalog } = lazily()
    renderTour('/', catalog)
    await act(async () => {})
    expect(load).not.toHaveBeenCalled()
    expect(api.registry).toBeNull()
    start('two-clicks')
    expect(await waitStep('Click A')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('loads the catalog for a ?tutorial= link, then starts the tutorial', async () => {
    const { load, catalog } = lazily()
    renderTour('/?tutorial=next-one', catalog)
    await waitStep('Look')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('loads the catalog to resume a tour after a reload', async () => {
    sessionStorage.setItem('tutorials.active', JSON.stringify({ id: 'two-clicks', index: 1 }))
    const { catalog } = lazily()
    renderTour('/', catalog)
    await waitStep('Click B')
  })

  it('drops a resumed tour whose tutorial the catalog no longer has', async () => {
    sessionStorage.setItem('tutorials.active', JSON.stringify({ id: 'gone', index: 0 }))
    const { load, catalog } = lazily()
    renderTour('/', catalog)
    await waitFor(() => expect(api.registry).toBe(REG))
    await waitFor(() => expect(api.tour).toBeNull())
    expect(load).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
