import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { parseBlocks, parseDoc, parseInline } from './markdown.js'
import { buildKnowledge, searchDocs } from './registry.js'
import { knowledge } from './index.js'
import KnowledgePage from './KnowledgePage.jsx'
import { Inline } from './Markdown.jsx'

describe('markdown', () => {
  it('reads inline bold, italic, code, math and links', () => {
    expect(parseInline('a **b** *c* `d` $e^2$ [f](https://x.org) [g](knowledge:h)')).toEqual([
      { type: 'text', text: 'a ' },
      { type: 'bold', children: [{ type: 'text', text: 'b' }] },
      { type: 'text', text: ' ' },
      { type: 'italic', children: [{ type: 'text', text: 'c' }] },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'd' },
      { type: 'text', text: ' ' },
      { type: 'math', text: 'e^2' },
      { type: 'text', text: ' ' },
      { type: 'link', href: 'https://x.org', children: [{ type: 'text', text: 'f' }] },
      { type: 'text', text: ' ' },
      { type: 'link', href: 'knowledge:h', children: [{ type: 'text', text: 'g' }] },
    ])
  })

  it('reads headings, lists, tables, code, display math and callouts', () => {
    const blocks = parseBlocks(
      [
        '## The method',
        'one line',
        'and its continuation',
        '',
        '- a',
        '- b',
        '  continued',
        '',
        '3. third',
        '',
        '| x | y |',
        '|---|---:|',
        '| 1 | 2 |',
        '',
        '```',
        'code here',
        '```',
        '$$',
        'a = b',
        '$$',
        '$$c = d$$',
        '> **Limit**',
        '> careful',
        '---',
      ].join('\n'),
    )
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'paragraph', 'list', 'list', 'table', 'code', 'math', 'math', 'quote', 'rule'])
    expect(blocks[0]).toMatchObject({ level: 2, id: 'the-method' })
    expect(blocks[1].children[0].text).toBe('one line and its continuation')
    expect(blocks[2].items[1][0].text).toBe('b continued')
    expect(blocks[3]).toMatchObject({ ordered: true, start: 3 })
    expect(blocks[4].align).toEqual([null, 'right'])
    expect(blocks[6].text).toBe('a = b')
    expect(blocks[7].text).toBe('c = d')
    expect(blocks[8]).toMatchObject({ kind: 'limit', title: 'Limit' })
  })

  it('reads the front matter and the table of contents', () => {
    const doc = parseDoc('---\nid: x\ntitle: The X\n---\n## One\ntext\n## Two\n')
    expect(doc.meta).toEqual({ id: 'x', title: 'The X' })
    expect(doc.toc).toEqual([{ id: 'one', text: 'One' }, { id: 'two', text: 'Two' }])
  })
})

describe('the knowledge docs', () => {
  it('every doc has a title, a known section, a summary and a References section', () => {
    expect(knowledge.docs.length).toBeGreaterThan(0)
    for (const d of knowledge.docs) {
      expect(d.title, d.id).not.toBe(d.id)
      expect(d.summary, d.id).not.toBe('')
      expect(knowledge.sections.find((s) => s.id === d.section)?.title, d.id).not.toBe(d.section)
      expect(d.toc.map((t) => t.text), d.id).toContain('References')
    }
  })

  it('every simulator doc says what goes in and what comes out', () => {
    for (const d of knowledge.docs.filter((x) => x.section !== 'foundations')) {
      const heads = d.toc.map((t) => t.text)
      expect(heads, d.id).toContain('Input')
      expect(heads, d.id).toContain('Output')
    }
  })

  it('links between docs point at docs that exist', () => {
    const walk = (nodes, out) => {
      for (const n of nodes || []) {
        if (n.type === 'link' && n.href.startsWith('knowledge:')) out.push(n.href.slice(10))
        walk(n.children, out)
        if (n.items) n.items.forEach((it) => walk(it, out))
        if (n.rows) n.rows.flat().forEach((c) => walk(c, out))
        if (n.head) n.head.forEach((c) => walk(c, out))
      }
      return out
    }
    for (const d of knowledge.docs) {
      for (const id of walk(d.blocks, [])) expect(knowledge.byId[id], `${d.id} -> ${id}`).toBeDefined()
    }
  })

  it('refuses two docs with the same id', () => {
    expect(() => buildKnowledge({ 'a.md': '---\nid: x\n---\n', 'b.md': '---\nid: x\n---\n' })).toThrow(/two docs/)
  })

  it('searches the text of the docs', () => {
    expect(searchDocs(knowledge, 'Dörfler').map((d) => d.id)).toContain('palace-mesh')
    expect(searchDocs(knowledge, 'zzzz-not-there')).toEqual([])
  })
})

describe('KnowledgePage', () => {
  const at = (path) =>
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/knowledge/:id" element={<KnowledgePage />} />
        </Routes>
      </MemoryRouter>,
    )

  it('lists the sections and their docs', () => {
    at('/knowledge')
    expect(screen.getByRole('heading', { name: 'Knowledge docs' })).toBeInTheDocument()
    expect(screen.getAllByText('Quantization').length).toBeGreaterThan(0)
  })

  it('opens a doc with its references as links', () => {
    at('/knowledge/palace-electrostatic')
    expect(screen.getByRole('heading', { level: 2, name: 'Electrostatic - the capacitance matrix' })).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'doi:10.1109/43.97624' })
    expect(link).toHaveAttribute('href', 'https://doi.org/10.1109/43.97624')
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('says so for a doc that does not exist', () => {
    at('/knowledge/nope')
    expect(screen.getByText(/There is no doc called/)).toBeInTheDocument()
  })
})

describe('Markdown links', () => {
  it('opens web and mail links and shows any other scheme as plain text', () => {
    const nodes = parseInline('[web](https://x.org) [mail](mailto:a@example.org) [bad](javascript:alert(1)) [file](file:///c/x)')
    render(<Inline nodes={nodes} />)
    expect(screen.getByText('web').closest('a').getAttribute('href')).toBe('https://x.org')
    expect(screen.getByText('mail').closest('a').getAttribute('href')).toBe('mailto:a@example.org')
    expect(screen.getByText('bad').closest('a')).toBeNull()
    expect(screen.getByText('file').closest('a')).toBeNull()
  })
})
