import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { BookOpen, Search } from 'lucide-react'
import Markdown from './Markdown.jsx'
import { knowledge as defaultKnowledge } from './index.js'
import { searchDocs } from './registry.js'
import './knowledge.css'

// A link to a doc in the list on the left; the open doc is marked active.
function DocLink({ doc, activeId }) {
  return (
    <Link to={`/knowledge/${doc.id}`} className={'kn-link' + (doc.id === activeId ? ' active' : '')}>
      {doc.title}
    </Link>
  )
}

/**
 * The knowledge docs page, at /knowledge and /knowledge/:id.
 *
 * The docs say how each solver works, why, how far to trust it and the papers behind it. The searchable list of docs
 * is on the left and the open doc on the right. /knowledge alone shows every section with its docs.
 *
 * @param {object} props
 * @param {object} [props.knowledge] The docs as buildKnowledge() returns them. Tests pass their own.
 */
export default function KnowledgePage({ knowledge = defaultKnowledge }) {
  const { id } = useParams()
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const doc = id ? knowledge.byId[id] : null
  const hits = useMemo(() => (query.trim() ? searchDocs(knowledge, query) : null), [knowledge, query])
  const articleRef = useRef(null)
  useEffect(() => {
    articleRef.current?.scrollTo?.(0, 0)
  }, [id])
  const open = (next) => navigate(`/knowledge/${next}`)

  return (
    <div className="kn-page">
      <nav className="kn-nav" aria-label="Knowledge docs">
        <h1 className="kn-heading">
          <BookOpen size={20} strokeWidth={1.75} aria-hidden="true" /> Knowledge
        </h1>
        <label className="kn-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" placeholder="Search the docs" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search the knowledge docs" />
        </label>
        {hits ? (
          <ul className="kn-list">
            {hits.length === 0 && <li className="muted kn-empty">Nothing matches</li>}
            {hits.map((hit) => (
              <li key={hit.id}>
                <DocLink doc={hit} activeId={id} />
              </li>
            ))}
          </ul>
        ) : (
          knowledge.sections.map((section) => (
            <div key={section.id} className="kn-section">
              <div className="kn-section-title">{section.title}</div>
              <ul className="kn-list">
                {section.docs.map((sectionDoc) => (
                  <li key={sectionDoc.id}>
                    <DocLink doc={sectionDoc} activeId={id} />
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </nav>
      <article className="kn-article" ref={articleRef}>
        {doc ? (
          <Doc doc={doc} onOpenDoc={open} />
        ) : id ? (
          <p className="muted">There is no doc called “{id}”. <Link to="/knowledge">All docs</Link></p>
        ) : (
          <Index knowledge={knowledge} />
        )}
      </article>
    </div>
  )
}

function Index({ knowledge }) {
  return (
    <div className="kn-index">
      <h2>Knowledge docs</h2>
      <p className="kn-lead">
        How the solvers and models behind the app work: the method, why it works, what it leaves out, how it was checked,
        and the papers it comes from. For how to use the app's screens, see the Tutorials.
      </p>
      {knowledge.sections.map((section) => (
        <section key={section.id}>
          <h3>{section.title}</h3>
          {section.summary && <p className="muted">{section.summary}</p>}
          <div className="kn-cards">
            {section.docs.map((sectionDoc) => (
              <Link key={sectionDoc.id} to={`/knowledge/${sectionDoc.id}`} className="kn-card">
                <span className="kn-card-title">{sectionDoc.title}</span>
                <span className="kn-card-summary">{sectionDoc.summary}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

function Doc({ doc, onOpenDoc }) {
  return (
    <>
      <header className="kn-doc-header">
        <h2>{doc.title}</h2>
        {doc.summary && <p className="kn-lead">{doc.summary}</p>}
        <div className="kn-meta">
          {doc.module && (
            <Link to={doc.module} className="kn-chip kn-chip-link">
              Open in the app: {doc.module}
            </Link>
          )}
          {doc.status && <span className="kn-chip">{doc.status}</span>}
          {doc.code.map((sourcePath) => (
            <code key={sourcePath} className="kn-chip kn-chip-code">
              {sourcePath}
            </code>
          ))}
        </div>
        {doc.toc.length > 2 && (
          <nav className="kn-toc" aria-label="On this page">
            {doc.toc.map((entry) => (
              <a
                key={entry.id}
                href={`#${entry.id}`}
                onClick={(event) => {
                  event.preventDefault()
                  document.getElementById(entry.id)?.scrollIntoView({ behavior: 'smooth' })
                }}
              >
                {entry.text}
              </a>
            ))}
          </nav>
        )}
      </header>
      <div className="kn-body">
        <Markdown blocks={doc.blocks} onOpenDoc={onOpenDoc} />
      </div>
    </>
  )
}
