import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import './ToolbarMenu.css'

// Two small building blocks for crowded tool bars: MenuButton opens a menu of commands and PopoverButton opens a small
// panel of settings. Both close on Escape without letting the key reach the page's own Escape handlers, which would
// also clear the selection.

/** Calls `close` on a mouse or touch press outside `wrap` while `open` is true. */
function useDismiss(open, wrap, close) {
  useEffect(() => {
    if (!open) return undefined
    const onDown = (e) => {
      if (wrap.current && !wrap.current.contains(e.target)) close()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
    }
  }, [open, wrap, close])
}

/**
 * A menu item's label with a trailing '…' hidden from screen readers.
 *
 * "Open…" is read as "Open", so a menu item keeps the accessible name of the button it replaces.
 */
function itemText(label) {
  if (typeof label !== 'string' || !label.endsWith('…')) return label
  return (
    <>
      {label.slice(0, -1)}
      <span aria-hidden="true">…</span>
    </>
  )
}

/**
 * A toolbar button that opens a menu of commands (role "menu" with "menuitem" children).
 *
 * Clicking an item runs it and closes the menu. Escape, Tab or a click outside also close it. The arrow keys, Home and
 * End move between the enabled items.
 *
 * @param {object} props
 * @param {React.ReactNode} props.label Button text.
 * @param {React.ReactNode} [props.icon] Icon before the label.
 * @param {Array<object>} props.items Menu entries, each `{ label, onSelect, icon, disabled, title, ariaLabel, dataTour,
 *   hint }` or `{ separator: true }`. A `label` may end in '…', which is shown but not read out.
 * @param {string} [props.title] Button tooltip.
 * @param {string} [props.className] Button class, 'btn' by default.
 * @param {string} [props.menuLabel] Accessible name of the menu, the label by default.
 * @param {string} [props.dataTour] `data-tour` anchor of the button.
 * @param {'start'|'end'} [props.align] Which edge of the button the menu lines up with.
 * @returns {JSX.Element} The button and, while open, its menu.
 */
export function MenuButton({ label, icon = null, items, title, className = 'btn', menuLabel = label, dataTour, align = 'start' }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef(null)
  const trigger = useRef(null)
  const menu = useRef(null)
  const focusFirst = useRef(false)
  const id = useId()
  const dismiss = useCallback(() => setOpen(false), [])
  useDismiss(open, wrap, dismiss)

  const enabledItems = () => [...(menu.current?.querySelectorAll('[role="menuitem"]:not([disabled])') ?? [])]
  useEffect(() => {
    if (open && focusFirst.current) enabledItems()[0]?.focus()
    focusFirst.current = false
  }, [open])

  const close = (refocus) => {
    setOpen(false)
    if (refocus) trigger.current?.focus()
  }

  const onMenuKey = (e) => {
    const list = enabledItems()
    const at = list.indexOf(document.activeElement)
    // Moves the focus to item `i`, wrapping around both ends; -1 is the last item.
    const go = (i) => {
      e.preventDefault()
      list[(i + list.length) % list.length]?.focus()
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close(true)
    } else if (e.key === 'ArrowDown') go(at + 1)
    else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(-1)
    else if (e.key === 'Tab') setOpen(false)
  }

  return (
    <span className="tb-menu" ref={wrap}>
      <button
        ref={trigger}
        type="button"
        className={`${className} tb-menu-trigger${open ? ' open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-tour={dataTour}
        title={title}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            focusFirst.current = true
            setOpen(true)
            if (open) enabledItems()[0]?.focus()
          } else if (e.key === 'Escape' && open) {
            e.stopPropagation()
            close(true)
          }
        }}
      >
        {icon}
        {label}
        <ChevronDown size={14} aria-hidden="true" className="tb-chevron" />
      </button>
      {open && (
        <div className={`tb-popup tb-menu-list${align === 'end' ? ' end' : ''}`} role="menu" id={id} aria-label={menuLabel} ref={menu} onKeyDown={onMenuKey}>
          {items.map((it, n) =>
            it.separator ? (
              <div key={`sep-${n}`} role="separator" className="tb-sep" />
            ) : (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="tb-item"
                disabled={it.disabled}
                aria-label={it.ariaLabel}
                title={it.title}
                data-tour={it.dataTour}
                onClick={() => {
                  close(true)
                  it.onSelect()
                }}
              >
                <span className="tb-item-icon" aria-hidden="true">{it.icon}</span>
                <span className="tb-item-label">{itemText(it.label)}</span>
                {it.hint && <kbd aria-hidden="true">{it.hint}</kbd>}
              </button>
            ),
          )}
        </div>
      )}
    </span>
  )
}

/**
 * A toolbar button that opens a small panel of settings (role "dialog").
 *
 * The panel holds check boxes, switches or a number and stays open while they are changed. Escape or a click outside
 * closes it.
 *
 * @param {object} props
 * @param {React.ReactNode} props.label Button text.
 * @param {React.ReactNode} [props.icon] Icon before the label.
 * @param {string} [props.title] Button tooltip.
 * @param {string} [props.className] Button class, 'btn' by default.
 * @param {string} [props.panelLabel] Accessible name of the panel, the label by default.
 * @param {string} [props.dataTour] `data-tour` anchor of the button.
 * @param {React.ReactNode} props.children Panel content.
 * @param {'start'|'end'} [props.align] Which edge of the button the panel lines up with.
 * @returns {JSX.Element} The button and, while open, its panel.
 */
export function PopoverButton({ label, icon = null, title, className = 'btn', panelLabel = label, dataTour, children, align = 'end' }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef(null)
  const trigger = useRef(null)
  const id = useId()
  const dismiss = useCallback(() => setOpen(false), [])
  useDismiss(open, wrap, dismiss)
  return (
    <span
      className="tb-menu"
      ref={wrap}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault()
          e.stopPropagation()
          setOpen(false)
          trigger.current?.focus()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`${className} tb-menu-trigger${open ? ' open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-tour={dataTour}
        title={title}
        onClick={() => setOpen(!open)}
      >
        {icon}
        {label}
        <ChevronDown size={14} aria-hidden="true" className="tb-chevron" />
      </button>
      {open && (
        <div className={`tb-popup tb-popover${align === 'end' ? ' end' : ''}`} role="dialog" id={id} aria-label={panelLabel}>
          {children}
        </div>
      )}
    </span>
  )
}
