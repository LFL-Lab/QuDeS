import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import AppearanceDialog from './AppearanceDialog.jsx'

describe('AppearanceDialog', () => {
  beforeEach(() => localStorage.clear())

  it('switches the color scheme, the mode and the accessibility mode', () => {
    render(<AppearanceDialog onClose={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: /Blueprint/ }))
    expect(document.documentElement.getAttribute('data-palette')).toBe('blueprint')
    expect(screen.getByRole('radio', { name: /Blueprint/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: /Dark/ }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    fireEvent.click(screen.getByRole('checkbox', { name: /Accessibility mode/ }))
    expect(document.documentElement.hasAttribute('data-a11y-contrast')).toBe(true)
    expect(screen.getByRole('checkbox', { name: /High contrast/ })).toBeChecked()
  })

  it('switches the surface style', () => {
    render(<AppearanceDialog onClose={() => {}} />)
    const group = screen.getByRole('radiogroup', { name: 'Surface style' })
    expect(screen.getByRole('radio', { name: /^Soft/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: /^Vivid/ }))
    expect(document.documentElement.getAttribute('data-style')).toBe('vivid')
    expect(screen.getByRole('radio', { name: /^Vivid/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: /^Flat/ }))
    expect(document.documentElement.getAttribute('data-style')).toBe('flat')
    expect(group.querySelectorAll('[aria-checked="true"]')).toHaveLength(1)
  })

  it('lists the surface style first, above the color scheme', () => {
    render(<AppearanceDialog onClose={() => {}} />)
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent.trim())
    expect(headings).toEqual(['Surface style', 'Light or dark', 'Color scheme', 'Accessibility'])
  })

  it('closes from the button and on Escape', () => {
    const onClose = vi.fn()
    render(<AppearanceDialog onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
