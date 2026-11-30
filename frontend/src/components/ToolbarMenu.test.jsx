import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MenuButton, PopoverButton } from './ToolbarMenu.jsx'

// ToolbarMenu.jsx: the menu button (File on the Design page) and the popover button (View on its canvas).
//
// What is specified here:
//   - the menu is closed at first; its button says so (aria-expanded) and opens it; a click on an item runs it and closes the
//     menu, a disabled item does nothing; an item named "Open…" is read as "Open";
//   - Escape closes it (and does not reach the page's own Escape handlers), so does a click outside, and a second click on
//     its button; arrow keys, Home and End move between the enabled items, ArrowDown on the button opens it on the first;
//   - the popover stays open while its controls are used, and closes on Escape or a click outside.

afterEach(cleanup)

function renderMenu(extra = {}) {
  const run = { a: vi.fn(), b: vi.fn(), c: vi.fn() }
  const items = [
    { label: 'Alpha', onSelect: run.a },
    { label: 'Open…', onSelect: run.b, title: 'Reopen one' },
    { separator: true },
    { label: 'Gone', onSelect: run.c, disabled: true },
    { label: 'Delete…', ariaLabel: 'Delete this thing', onSelect: run.c, ...extra },
  ]
  render(
    <div>
      <MenuButton label="File" items={items} />
      <button type="button">elsewhere</button>
    </div>,
  )
  return run
}

const fileButton = () => screen.getByRole('button', { name: 'File' })

describe('MenuButton', () => {
  it('opens on a click, runs the item picked and closes; a disabled item does nothing', () => {
    const run = renderMenu()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(fileButton()).toHaveAttribute('aria-expanded', 'false')
    expect(fileButton()).toHaveAttribute('aria-haspopup', 'menu')
    fireEvent.click(fileButton())
    expect(fileButton()).toHaveAttribute('aria-expanded', 'true')
    const menu = screen.getByRole('menu', { name: 'File' })
    expect(menu).toBeInTheDocument()
    expect(screen.getAllByRole('menuitem').map((m) => m.getAttribute('aria-label') ?? m.textContent)).toEqual(['Alpha', 'Open…', 'Gone', 'Delete this thing'])
    expect(screen.getByRole('menuitem', { name: 'Open' })).toHaveAttribute('title', 'Reopen one') // the '…' is not read out
    expect(screen.getByRole('separator')).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Gone' })).toBeDisabled()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Gone' }))
    expect(run.c).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open' }))
    expect(run.b).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(fileButton()).toHaveFocus() // focus goes back to the button
  })

  it('closes on Escape without the key reaching the page, on a click outside, and on a second click of its button', () => {
    renderMenu()
    const onWindowKey = vi.fn()
    window.addEventListener('keydown', onWindowKey)
    fireEvent.click(fileButton())
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Alpha' }), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(onWindowKey).not.toHaveBeenCalled()
    expect(fileButton()).toHaveFocus()
    window.removeEventListener('keydown', onWindowKey)

    fireEvent.click(fileButton())
    fireEvent.mouseDown(screen.getByRole('button', { name: 'elsewhere' }))
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(fileButton())
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: 'Alpha' })) // inside: stays open
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(fileButton())
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('is used from the keyboard: ArrowDown opens it on the first item, the arrows, Home and End skip disabled items', () => {
    const run = renderMenu()
    fileButton().focus()
    fireEvent.keyDown(fileButton(), { key: 'ArrowDown' })
    const item = (name) => screen.getByRole('menuitem', { name })
    expect(item('Alpha')).toHaveFocus()
    fireEvent.keyDown(item('Alpha'), { key: 'ArrowDown' })
    expect(item('Open')).toHaveFocus()
    fireEvent.keyDown(item('Open'), { key: 'ArrowDown' })
    expect(item('Delete this thing')).toHaveFocus() // 'Gone' is disabled
    fireEvent.keyDown(item('Delete this thing'), { key: 'ArrowDown' })
    expect(item('Alpha')).toHaveFocus() // round again
    fireEvent.keyDown(item('Alpha'), { key: 'ArrowUp' })
    expect(item('Delete this thing')).toHaveFocus()
    fireEvent.keyDown(item('Delete this thing'), { key: 'Home' })
    expect(item('Alpha')).toHaveFocus()
    fireEvent.keyDown(item('Alpha'), { key: 'End' })
    expect(item('Delete this thing')).toHaveFocus()
    fireEvent.click(item('Delete this thing')) // Enter on a focused button clicks it
    expect(run.c).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('PopoverButton', () => {
  function renderPopover() {
    const onCheck = vi.fn()
    render(
      <div>
        <PopoverButton label="View" panelLabel="View settings">
          <label>
            <input type="checkbox" aria-label="Show grid" onChange={onCheck} /> Grid
          </label>
        </PopoverButton>
        <button type="button">elsewhere</button>
      </div>,
    )
    return onCheck
  }

  it('stays open while its controls are used; Escape and a click outside close it', () => {
    const onCheck = renderPopover()
    const view = screen.getByRole('button', { name: 'View' })
    expect(view).toHaveAttribute('aria-haspopup', 'dialog')
    expect(screen.queryByRole('checkbox', { name: 'Show grid' })).toBeNull()
    fireEvent.click(view)
    expect(view).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('dialog', { name: 'View settings' })).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole('checkbox', { name: 'Show grid' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show grid' }))
    expect(onCheck).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'View settings' })).toBeInTheDocument() // still open

    const onWindowKey = vi.fn()
    window.addEventListener('keydown', onWindowKey)
    fireEvent.keyDown(screen.getByRole('checkbox', { name: 'Show grid' }), { key: 'Escape' })
    window.removeEventListener('keydown', onWindowKey)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onWindowKey).not.toHaveBeenCalled()
    expect(view).toHaveFocus()

    fireEvent.click(view)
    fireEvent.mouseDown(screen.getByRole('button', { name: 'elsewhere' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(view).toHaveAttribute('aria-expanded', 'false')
  })
})
