import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ThemeToggle from './ThemeToggle.jsx'
import { useTheme } from '../hooks/useTheme.js'

// useTheme: light/dark, mirrored onto <html data-theme>, which the CSS variables
// in index.css branch on. The mode lives in qudes.appearance.v1; "theme" mirrors
// the scheme shown. With no saved choice it follows the OS (prefers-color-scheme).
function mockSystemDark(dark) {
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    matches: dark && query === '(prefers-color-scheme: dark)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})
afterEach(() => vi.restoreAllMocks())

describe('useTheme', () => {
  it('defaults to the OS preference: light', () => {
    mockSystemDark(false)
    const { result } = renderHook(() => useTheme())
    expect(result.current.theme).toBe('light')
    expect(document.documentElement).toHaveAttribute('data-theme', 'light')
  })

  it('defaults to the OS preference: dark', () => {
    mockSystemDark(true)
    const { result } = renderHook(() => useTheme())
    expect(result.current.theme).toBe('dark')
  })

  it('a saved choice wins over the OS preference', () => {
    mockSystemDark(true)
    localStorage.setItem('theme', 'light')
    const { result } = renderHook(() => useTheme())
    expect(result.current.theme).toBe('light')
  })

  it('toggleTheme flips the theme, the <html> attribute and the saved value', () => {
    mockSystemDark(false)
    const { result } = renderHook(() => useTheme())
    act(() => result.current.toggleTheme())
    expect(result.current.theme).toBe('dark')
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
    expect(localStorage.getItem('theme')).toBe('dark')
    act(() => result.current.toggleTheme())
    expect(result.current.theme).toBe('light')
    expect(localStorage.getItem('theme')).toBe('light')
  })
})

describe('ThemeToggle', () => {
  it('in light mode offers "Dark mode"; clicking switches to dark and offers "Light mode"', () => {
    mockSystemDark(false)
    render(<ThemeToggle />)
    const btn = screen.getByRole('button', { name: 'Switch to dark mode' })
    expect(btn).toHaveAttribute('title', 'Switch to dark mode')
    expect(btn).toHaveTextContent('Dark mode')
    fireEvent.click(btn)
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toHaveTextContent('Light mode')
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
  })

  it('starts in dark mode when that was saved', () => {
    localStorage.setItem('theme', 'dark')
    render(<ThemeToggle />)
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument()
  })
})
