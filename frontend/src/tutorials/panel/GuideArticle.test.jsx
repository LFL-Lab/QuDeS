import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// GuideArticle: the "read it as a web page" form of a tutorial (tutorials/panel/GuideArticle.jsx).
//
// It lays out a whole tutorial: the overview, a demo clip of the whole task when one was recorded, "Before you start"
// (the tutorial's requirements and links to prerequisite tutorials), the numbered steps (title, text, optional detail,
// code block, screenshot or clip, tip), "Good to know" tips, "If something goes wrong" (problem -> fix) and
// "Related tutorials". Text uses the tutorial inline markup (format.js), so tutorial links are buttons that call
// onOpenTutorial(id). Ids of prerequisites / related tutorials missing from the registry are skipped.
//
// Media: scripts/capture-tutorials.mjs records screenshots (.webp) and clips (.webm) into
// /tutorials/media/<tutorial>/<step>.*, plus manifest.json saying which exist ({ "<tutorial>/<step>": { image, clip } }).
// The manifest is fetched once per page load (cached); a step not in it shows no media, so the page never asks for a
// missing file; a missing or broken manifest means no media at all. A clip plays only while it is on screen.

const MANIFEST = {
  'place-qubit/demo': { clip: true },
  'place-qubit/open': { image: true },
  'place-qubit/move': { image: true, clip: true },
}

function registry(...tutorials) {
  return { byId: new Map(tutorials.map((t) => [t.id, t])) }
}

const tutorial = {
  id: 'place-qubit',
  title: 'Place a qubit',
  overview: 'Put a **transmon** on the chip. See [the basics](tutorial:basics).',
  prerequisites: ['basics', 'not-a-tutorial'],
  requires: [{ message: 'A design must be `loaded`.' }],
  related: ['route-cpw', 'gone'],
  tips: ['Press [[Ctrl+Z]] to undo.'],
  troubleshooting: [{ problem: 'Nothing happens', fix: 'Reload, then try [again](tutorial:basics).' }],
  steps: [
    { id: 'open', title: 'Open Design', text: 'Click **Design**.', detail: 'It is in the sidebar.', tip: 'Any page works.' },
    { id: 'move', title: 'Move it', text: 'Drag the qubit.', code: 'q.options.pos_x = "1mm"' },
    { id: 'save', title: 'Save', text: 'Press save.' },
  ],
}
const reg = registry(
  tutorial,
  { id: 'basics', title: 'The basics', summary: 'Start here' },
  { id: 'route-cpw', title: 'Route a CPW', summary: 'Connect two pads' },
)

let GuideArticle
let fetchMock
async function load(manifest = MANIFEST, ok = true) {
  vi.resetModules() // the manifest is cached per module load
  fetchMock = vi.fn().mockResolvedValue({ ok, json: async () => manifest })
  vi.stubGlobal('fetch', fetchMock)
  GuideArticle = (await import('./GuideArticle.jsx')).default
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('GuideArticle text', () => {
  beforeEach(() => load())

  it('shows the overview with its markup and the steps numbered in order', async () => {
    render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    const article = screen.getByTestId('guide-article')
    expect(within(article).getByText('transmon').tagName).toBe('STRONG')
    const steps = within(article).getAllByRole('heading', { level: 4 }).filter((h) => h.closest('.tut-step'))
    expect(steps.map((h) => h.textContent)).toEqual(['1 Open Design', '2 Move it', '3 Save'])
    expect(document.getElementById('step-move')).not.toBeNull() // steps can be linked to
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/tutorials/media/manifest.json'))
  })

  it('a step shows its detail, tip and code when it has them', () => {
    render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    expect(screen.getByText('It is in the sidebar.')).toHaveClass('tut-detail')
    expect(screen.getByText('Any page works.').closest('.tut-callout')).not.toBeNull()
    expect(screen.getAllByTestId('step-code')).toHaveLength(1)
    expect(screen.getByTestId('step-code')).toHaveTextContent('q.options.pos_x = "1mm"')
  })

  it('"Before you start" lists the requirements and the known prerequisites, which open on click', () => {
    const onOpen = vi.fn()
    render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={onOpen} />)
    const before = screen.getByRole('heading', { name: 'Before you start' }).closest('section')
    const items = within(before).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(['A design must be loaded.', 'Helpful first: The basics']) // unknown id skipped
    fireEvent.click(within(before).getByRole('button', { name: 'The basics' }))
    expect(onOpen).toHaveBeenCalledWith('basics')
  })

  it('tips, troubleshooting and related tutorials have their own sections', () => {
    const onOpen = vi.fn()
    render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={onOpen} />)
    const tips = screen.getByRole('heading', { name: 'Good to know' }).closest('section')
    expect(within(tips).getByText('Ctrl+Z').tagName).toBe('KBD')
    const trouble = screen.getByRole('heading', { name: 'If something goes wrong' }).closest('section')
    expect(within(trouble).getByText(/Nothing happens/).tagName).toBe('DT')
    fireEvent.click(within(trouble).getByRole('button', { name: 'again' })) // a tutorial link inside a fix
    expect(onOpen).toHaveBeenLastCalledWith('basics')
    const related = screen.getByRole('heading', { name: 'Related tutorials' }).closest('section')
    expect(within(related).getAllByRole('listitem')).toHaveLength(1) // 'gone' is not in the registry
    expect(related).toHaveTextContent('Route a CPW - Connect two pads')
    fireEvent.click(within(related).getByRole('button', { name: 'Route a CPW' }))
    expect(onOpen).toHaveBeenLastCalledWith('route-cpw')
  })

  it('a bare tutorial has only its steps', () => {
    render(<GuideArticle tutorial={{ id: 'bare', title: 'Bare', steps: [{ id: 'a', title: 'Only step', text: 'Do it.' }] }} registry={registry()} onOpenTutorial={() => {}} />)
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['1 Only step'])
    expect(document.querySelector('.tut-overview')).toBeNull()
  })
})

describe('GuideArticle media', () => {
  it('shows a screenshot or a clip for the steps the manifest lists, and the demo clip', async () => {
    await load()
    render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    expect(await screen.findByRole('img', { name: 'Screenshot: Open Design' })).toHaveAttribute('src', '/tutorials/media/place-qubit/open.webp')
    const clip = screen.getByLabelText('Video: Move it')
    expect(clip.tagName).toBe('VIDEO')
    expect(clip).toHaveAttribute('src', '/tutorials/media/place-qubit/move.webm')
    expect(clip).toHaveAttribute('poster', '/tutorials/media/place-qubit/move.webp') // its screenshot until it plays
    expect(clip.muted).toBe(true)
    expect(screen.getByLabelText('Video: Place a qubit')).toHaveAttribute('src', '/tutorials/media/place-qubit/demo.webm')
    expect(screen.getByText('The whole task in one clip.')).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'Screenshot: Save' })).toBeNull() // not recorded
  })

  it('fetches the manifest only once per page load', async () => {
    await load()
    const { unmount } = render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    await screen.findByRole('img', { name: 'Screenshot: Open Design' })
    unmount()
    render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    await screen.findByRole('img', { name: 'Screenshot: Open Design' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('no manifest (404) or a failed fetch: no media', async () => {
    await load(MANIFEST, false)
    const { unmount } = render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await act(async () => {})
    expect(document.querySelector('figure')).toBeNull()
    unmount()
    vi.resetModules()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const Fresh = (await import('./GuideArticle.jsx')).default
    render(<Fresh tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    await act(async () => {})
    expect(document.querySelector('figure')).toBeNull()
  })

  it('a clip plays while it is on screen and pauses when it leaves', async () => {
    const observers = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb) {
          this.cb = cb
          this.disconnect = vi.fn()
          observers.push(this)
        }
        observe(el) {
          this.el = el
        }
      },
    )
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    await load({ 'place-qubit/move': { clip: true } })
    const { unmount } = render(<GuideArticle tutorial={tutorial} registry={reg} onOpenTutorial={() => {}} />)
    const clip = await screen.findByLabelText('Video: Move it')
    expect(clip).not.toHaveAttribute('poster') // no screenshot recorded for it
    const io = observers.find((o) => o.el === clip)
    io.cb([{ isIntersecting: true }])
    expect(play).toHaveBeenCalledTimes(1)
    io.cb([{ isIntersecting: false }])
    expect(pause).toHaveBeenCalledTimes(1)
    unmount()
    expect(io.disconnect).toHaveBeenCalled()
  })
})
