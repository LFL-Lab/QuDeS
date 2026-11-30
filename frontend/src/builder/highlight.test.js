import { describe, expect, it } from 'vitest'
import { highlightJson, highlightPython } from './highlight.js'

// The Code tab's highlighting (builder/highlight.js): tokens that join back into the text, marked by kind.
const marked = (tokens) => tokens.filter(([k]) => k).map(([k, t]) => `${k}:${t}`)

describe('highlight', () => {
  it('Python: keywords, the names after def and class, strings, comments, numbers, decorators, builtins', () => {
    const src = '@decor\nclass Pad(QComponent):\n    def make(self):\n        w = 2.5e-3  # width\n        return f"x{w}" if True else None\n'
    const tokens = highlightPython(src)
    expect(tokens.map(([, t]) => t).join('')).toBe(src) // nothing lost
    expect(marked(tokens)).toEqual([
      'decorator:@decor', 'keyword:class', 'class:Pad', 'keyword:def', 'function:make', 'builtin:self', 'number:2.5e-3', 'comment:# width',
      'keyword:return', 'string:f"x{w}"', 'keyword:if', 'keyword:True', 'keyword:else', 'keyword:None',
    ])
  })

  it('Python: a triple-quoted string spans lines', () => {
    const tokens = highlightPython('"""one\ntwo"""\nx = 1')
    expect(tokens[0]).toEqual(['string', '"""one\ntwo"""'])
  })

  it('JSON: keys apart from string values; numbers, true / false / null', () => {
    const src = '{\n  "name": "Pad",\n  "value": -1.5e2,\n  "on": true,\n  "x": null\n}'
    const tokens = highlightJson(src)
    expect(tokens.map(([, t]) => t).join('')).toBe(src)
    expect(marked(tokens)).toEqual(['key:"name"', 'string:"Pad"', 'key:"value"', 'number:-1.5e2', 'key:"on"', 'keyword:true', 'key:"x"', 'keyword:null'])
  })
})
