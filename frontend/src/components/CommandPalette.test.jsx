import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CommandPalette, { COMMAND_EVENT, OPEN_EVENT, matchScore } from './CommandPalette.jsx'

// The command palette: Ctrl+K (or the sidebar's Search) opens it; typing filters pages, Modules calculators, actions and
// tutorials; arrows and Enter run one; Esc closes and gives focus back; the last few commands come first next time.

const tut = { value: null }
vi.mock('../tutorials/TutorialsContext.jsx', () => ({ useTutorialsOptional: () => tut.value }))
vi.mock('../assistant/AssistantContext.jsx', () => ({ useAssistantOptional: () => null }))

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>
}

function renderPalette() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <button type="button">before</button>
      <CommandPalette />
      <Where />
    </MemoryRouter>,
  )
}

const ctrlK = () => fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
const box = () => screen.getByRole('combobox')

beforeEach(() => {
  localStorage.clear()
  tut.value = {
    registry: { tutorials: [{ id: 'app-tour', title: 'Tour the app', sectionTitle: 'Getting started', keywords: ['overview'] }] },
    togglePanel: vi.fn(),
    showTutorial: vi.fn(),
  }
})

describe('CommandPalette', () => {
  it('opens with Ctrl+K, finds a page and goes there', () => {
    renderPalette()
    expect(screen.queryByRole('dialog')).toBeNull()
    ctrlK()
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument()
    fireEvent.change(box(), { target: { value: 'results' } })
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Results')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByTestId('where')).toHaveTextContent('/results')
  })

  it('leaves Ctrl+K to a terminal', () => {
    renderPalette()
    const terminal = document.createElement('div')
    terminal.className = 'xterm'
    const input = document.createElement('textarea')
    terminal.appendChild(input)
    document.body.appendChild(terminal)
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    terminal.remove()
  })

  it('leaves Ctrl+K to text fields, text areas, selects and editable text', () => {
    renderPalette()
    const field = (html) => {
      const holder = document.createElement('div')
      holder.innerHTML = html
      document.body.appendChild(holder)
      return holder
    }
    for (const html of ['<input type="text" />', '<input />', '<textarea></textarea>', '<select><option>a</option></select>', '<div contenteditable="true"><span>x</span></div>']) {
      const holder = field(html)
      fireEvent.keyDown(holder.firstElementChild.firstElementChild || holder.firstElementChild, { key: 'k', ctrlKey: true })
      expect(screen.queryByRole('dialog')).toBeNull()
      holder.remove()
    }
    const checkbox = field('<input type="checkbox" />')
    fireEvent.keyDown(checkbox.firstElementChild, { key: 'k', ctrlKey: true })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    checkbox.remove()
  })

  it('closes with Ctrl+K from its own box', () => {
    renderPalette()
    ctrlK()
    fireEvent.keyDown(box(), { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses Cmd+K on a Mac and leaves Ctrl+K alone there', () => {
    const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    try {
      renderPalette()
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.keyDown(window, { key: 'k', metaKey: true })
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(screen.getByText('⌘')).toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps Tab inside the dialog', () => {
    renderPalette()
    ctrlK()
    expect(fireEvent.keyDown(box(), { key: 'Tab' })).toBe(false)
    expect(box()).toHaveFocus()
    expect(fireEvent.keyDown(box(), { key: 'Tab', shiftKey: true })).toBe(false)
    expect(box()).toHaveFocus()
  })

  it('closes with Escape after a press on the footer, without the page behind seeing the key', () => {
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    try {
      renderPalette()
      ctrlK()
      const footer = document.querySelector('.cmdk-foot')
      expect(fireEvent.mouseDown(footer)).toBe(false) // the press is canceled, so the box keeps the focus
      expect(box()).toHaveFocus()
      behind.mockClear()
      fireEvent.keyDown(footer, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(behind).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', behind)
    }
  })

  it('gives the focus back to the button that opened it', () => {
    renderPalette()
    const opener = screen.getByRole('button', { name: 'before' })
    opener.focus()
    ctrlK()
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(opener).toHaveFocus()
  })

  it('finds Modules calculators by name and moves with the arrows', () => {
    renderPalette()
    ctrlK()
    fireEvent.change(box(), { target: { value: 'transmon' } })
    const first = screen.getAllByRole('option')[0]
    expect(first).toHaveTextContent('Transmon design')
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(screen.getByTestId('where')).toHaveTextContent('/modules/transmon')
  })

  it('lists tutorials only while typing, and opens one in the tutorials panel', () => {
    renderPalette()
    ctrlK()
    expect(screen.queryByText('Tour the app')).toBeNull()
    fireEvent.change(box(), { target: { value: 'overview' } })
    fireEvent.click(screen.getByRole('option', { name: /Tour the app/ }))
    expect(tut.value.showTutorial).toHaveBeenCalledWith('app-tour')
  })

  it('asks the sidebar for its tools by event', () => {
    const seen = vi.fn()
    window.addEventListener(COMMAND_EVENT, (e) => seen(e.detail.id), { once: true })
    renderPalette()
    ctrlK()
    fireEvent.change(box(), { target: { value: 'report a bug' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(seen).toHaveBeenCalledWith('report-bug')
  })

  it('says when nothing matches, closes with Esc and gives focus back', () => {
    renderPalette()
    const before = screen.getByRole('button', { name: 'before' })
    before.focus()
    ctrlK()
    fireEvent.change(box(), { target: { value: 'zzzz' } })
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument()
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(before).toHaveFocus()
  })

  it('opens from the sidebar event, and shows recent commands first', () => {
    renderPalette()
    act(() => window.dispatchEvent(new Event(OPEN_EVENT)))
    fireEvent.change(box(), { target: { value: 'hpc' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    ctrlK()
    expect(screen.getByText('Recent')).toBeInTheDocument()
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('HPC')
  })

  it('scores label matches above keyword matches, and needs every word', () => {
    const cmd = { label: 'QCap capacitance', group: 'Modules', keywords: 'network estimate' }
    expect(matchScore(cmd, 'qcap')).toBeGreaterThan(matchScore(cmd, 'capacitance'))
    expect(matchScore(cmd, 'capacitance')).toBeGreaterThan(matchScore(cmd, 'network'))
    expect(matchScore(cmd, 'network qcap')).not.toBeNull()
    expect(matchScore(cmd, 'network slow')).toBeNull()
  })
})
