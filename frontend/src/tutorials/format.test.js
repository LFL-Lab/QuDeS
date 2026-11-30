import { describe, expect, it } from 'vitest'
import { parseInline, stripInline } from './format.js'

// Inline markup of tutorial text: **bold**, `code`, [[Key]], [label](tutorial:id). Never HTML.
describe('parseInline', () => {
  it('splits text into typed parts', () => {
    expect(parseInline('Click **Save**, then press [[Ctrl+S]] or type `a.py`.')).toEqual([
      { type: 'text', text: 'Click ' },
      { type: 'bold', text: 'Save' },
      { type: 'text', text: ', then press ' },
      { type: 'kbd', text: 'Ctrl+S' },
      { type: 'text', text: ' or type ' },
      { type: 'code', text: 'a.py' },
      { type: 'text', text: '.' },
    ])
  })
  it('recognizes tutorial links', () => {
    expect(parseInline('See [Add a port](tutorial:add-wave-port).')[1]).toEqual({ type: 'link', text: 'Add a port', id: 'add-wave-port' })
  })
  it('leaves other brackets and HTML as plain text', () => {
    expect(parseInline('<b>x</b> [not a link](http://x)')).toEqual([{ type: 'text', text: '<b>x</b> [not a link](http://x)' }])
  })
  it('handles empty / non-string input', () => {
    expect(parseInline('')).toEqual([])
    expect(parseInline(undefined)).toEqual([])
  })
})

describe('stripInline', () => {
  it('drops the markup characters', () => {
    expect(stripInline('Click **Save** (`x`) [[Esc]] [go](tutorial:a-b)')).toBe('Click Save (x) Esc go')
  })
})

describe('math', () => {
  it('recognizes $...$ as LaTeX and keeps ordinary dollar amounts out of it', () => {
    expect(parseInline('Use $E_J/E_C$ here')).toEqual([
      { type: 'text', text: 'Use ' },
      { type: 'math', text: 'E_J/E_C' },
      { type: 'text', text: ' here' },
    ])
    expect(stripInline('ratio $E_J/E_C$ above 20')).toBe('ratio E_J/E_C above 20')
    expect(parseInline('costs $5 and $10')).toEqual([{ type: 'text', text: 'costs $5 and $10' }])
    expect(parseInline('$5 per run')).toEqual([{ type: 'text', text: '$5 per run' }])
  })
})
