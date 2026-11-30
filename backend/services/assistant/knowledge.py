"""What the assistant knows about the app.

Two sources are searched. The Knowledge docs (``frontend/src/knowledge/content/*.md``, the pages of the Knowledge
sidebar tab) are cut into one section per heading. The tutorial catalog (``docs/tutorials.md``) is generated from the frontend's tutorials. The search is a plain word
search with inverse-document-frequency weights, because the documents are small and the model reads what it finds.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

from backend.services import app_paths

_WORD = re.compile(r'[a-z0-9]+')
_STOP = frozenset('a an and are as at be by can do does for from how i in is it my of on or the this to what when where '
                  'which with you your me not no'.split())

# A query word found in a section's title counts this many times as much as one found in its text.
_TITLE_WEIGHT = 2.5
# Score of a query word longer than _PREFIX_MIN_CHARS that only starts a section word ("port" finds "ports").
_PREFIX_SCORE = 0.5
_PREFIX_MIN_CHARS = 3
# A search snippet: its length and how much text before the first hit it shows (characters).
_SNIPPET_CHARS = 400
_SNIPPET_LEAD_CHARS = 120


def docs_dir() -> Path:
    """Return the app's documentation folder."""
    return app_paths.ROOT / 'docs'


def knowledge_dir() -> Path:
    """Return the folder of the Knowledge docs."""
    return app_paths.ROOT / 'frontend' / 'src' / 'knowledge' / 'content'


def _words(text: str) -> list[str]:
    """The lower-case words of `text`, stop words left out."""
    return [w for w in _WORD.findall(text.lower()) if w not in _STOP]


@dataclass
class Section:
    """One headed section of a Knowledge doc."""

    doc: str  # file stem, e.g. 'palace-running'
    title: str
    text: str
    words: set[str] = field(default_factory=set)


@dataclass
class Tutorial:
    """One tutorial from the catalog."""

    id: str
    title: str
    section: str
    level: str
    summary: str
    text: str
    words: set[str] = field(default_factory=set)


def _split(stem: str, text: str) -> list[Section]:
    """Cut a doc into one section per heading of level 1 to 3.

    The text before the first heading becomes a section titled with the file stem. Empty sections are dropped.
    """
    found: list[Section] = []
    title, lines = stem, []
    for line in text.splitlines():
        heading = re.match(r'^#{1,3}\s+(.*)', line)
        if heading:
            if ''.join(lines).strip():
                found.append(Section(stem, title, '\n'.join(lines).strip()))
            title, lines = heading.group(1).strip(), []
        else:
            lines.append(line)
    if ''.join(lines).strip():
        found.append(Section(stem, title, '\n'.join(lines).strip()))
    for section in found:
        section.words = set(_words(f'{section.title} {section.text}'))
    return found


@lru_cache(maxsize=1)
def sections() -> list[Section]:
    """Return every section of the Knowledge docs, read once."""
    found: list[Section] = []
    for path in sorted(knowledge_dir().glob('*.md')):
        found.extend(_split(path.stem, path.read_text(encoding='utf-8')))
    return found


@lru_cache(maxsize=1)
def tutorials() -> list[Tutorial]:
    """Return the tutorials of the catalog, read once, or [] when the catalog is missing.

    Each ``##`` heading names a section. Each ``###`` heading starts a tutorial, whose block must hold a line with
    the id in backticks, a dash and the level. The first non-empty line after the heading that does not start with a
    backtick is its summary.
    """
    path = docs_dir() / 'tutorials.md'
    try:
        text = path.read_text(encoding='utf-8')
    except OSError:
        return []
    found: list[Tutorial] = []
    section = ''
    for block in re.split(r'^(?=## |### )', text, flags=re.M):
        if block.startswith('## '):
            section = block.splitlines()[0][3:].strip()
            continue
        if not block.startswith('### '):
            continue
        lines = block.splitlines()
        id_line = re.search(r'^`([a-z0-9-]+)` - (\w+)', block, flags=re.M)
        if not id_line:
            continue
        body = [line for line in lines[1:] if line.strip() and not line.startswith('`')]
        summary = body[0].strip() if body else ''
        tutorial = Tutorial(id_line.group(1), lines[0][4:].strip(), section, id_line.group(2), summary,
                            '\n'.join(lines[1:]).strip())
        # The title is counted twice so that it weighs more than the body.
        tutorial.words = set(_words(f'{tutorial.title} {tutorial.title} {tutorial.text} {section}'))
        found.append(tutorial)
    return found


def _idf(items) -> dict[str, float]:
    """Inverse document frequency of each word, so rare words count more than ones every section has ("click")."""
    n = len(items) or 1
    doc_count: dict[str, int] = {}
    for item in items:
        for word in item.words:
            doc_count[word] = doc_count.get(word, 0) + 1
    return {word: math.log(1 + n / count) for word, count in doc_count.items()}


def _score(query: list[str], words: set[str], title: str, idf: dict[str, float]) -> float:
    """How well a section or tutorial matches the query words."""
    title_words = set(_words(title))
    score = 0.0
    for word in query:
        weight = idf.get(word, 1.0)
        if word in words:
            score += weight * (_TITLE_WEIGHT if word in title_words else 1.0)
        elif len(word) > _PREFIX_MIN_CHARS and any(x.startswith(word) for x in words):
            score += _PREFIX_SCORE
    return score


@lru_cache(maxsize=1)
def _section_idf() -> dict[str, float]:
    return _idf(sections())


@lru_cache(maxsize=1)
def _tutorial_idf() -> dict[str, float]:
    return _idf(tutorials())


def search_docs(query: str, limit: int = 6) -> list[dict]:
    """Return the best-matching doc sections, each as its doc, section title and a snippet around the first hit."""
    query_words = _words(query)
    idf = _section_idf()
    ranked = sorted(((s, _score(query_words, s.words, s.title, idf)) for s in sections()), key=lambda pair: -pair[1])
    return [{'doc': s.doc, 'section': s.title, 'snippet': _snippet(s.text, query_words)}
            for s, score in ranked[:limit] if score > 0]


def _snippet(text: str, q: list[str], size: int = _SNIPPET_CHARS) -> str:
    """A one-line excerpt of `text` that starts a little before the first query word it contains."""
    lower = text.lower()
    first_hit = min((i for i in (lower.find(w) for w in q) if i >= 0), default=0)
    start = max(0, first_hit - _SNIPPET_LEAD_CHARS)
    excerpt = text[start:start + size].replace('\n', ' ')
    if start:
        excerpt = '...' + excerpt
    if start + size < len(text):
        excerpt += '...'
    return excerpt


def read_doc(doc: str, section: str | None = None, limit: int = 12000) -> dict:
    """Return a Knowledge doc's text, or only its sections whose title contains `section`.

    Parameters
    ----------
    doc : str
        The doc's file stem.
    section : str, optional
        Part of a section title (case-insensitive).
    limit : int
        Longest text returned (characters). A cut text also lists the section titles.
    """
    parts = [s for s in sections() if s.doc == doc]
    if not parts:
        return {'error': f'No document {doc!r}. Documents: {", ".join(list_docs())}.'}
    if section:
        wanted = section.lower()
        matching = [s for s in parts if wanted in s.title.lower()]
        if not matching:
            return {'error': f'{doc} has no section like {section!r}.', 'sections': [s.title for s in parts]}
        parts = matching
    text = '\n\n'.join(f'## {s.title}\n{s.text}' for s in parts)
    result = {'doc': doc, 'text': text[:limit]}
    if len(text) > limit:
        result['truncated'] = True
        result['sections'] = [s.title for s in parts]
    return result


def list_docs() -> list[str]:
    """Return the Knowledge docs' names, sorted."""
    return sorted({s.doc for s in sections()})


def find_tutorials(query: str, limit: int = 6) -> list[dict]:
    """Return the best-matching tutorials with their id, title, section, level and summary."""
    query_words = _words(query)
    idf = _tutorial_idf()
    ranked = sorted(((t, _score(query_words, t.words, t.title, idf)) for t in tutorials()), key=lambda pair: -pair[1])
    return [{'id': t.id, 'title': t.title, 'section': t.section, 'level': t.level, 'summary': t.summary}
            for t, score in ranked[:limit] if score > 0]
