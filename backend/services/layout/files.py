"""Where the Design tab keeps its documents and the scripts generated from them.

Each design is two files side by side. ``<name>.py`` is what the Simulate tab loads, and ``<name>.design.json`` is the
Design tab's document, to reopen and edit. The folder is ``<app>/user_data/layouts`` (app_paths) unless
QUDES_LAYOUT_DIR says otherwise.

Templates are designs to start from. They live in app_paths.templates_dir, under version control.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

from backend.services.layout import document as docmod
from backend.services import app_paths, atomic

DOC_SUFFIX = '.design.json'

# A design, chip or template name: a Python identifier in ASCII.
_NAME = r'[A-Za-z_][A-Za-z0-9_]*'


def layouts_dir() -> Path:
    """Return the default folder for designs."""
    return app_paths.layouts_dir()


def _folder(directory: str | None) -> Path:
    """Return the folder named by the request (with ~ expanded, and absolute), else the default one."""
    folder = Path(directory).expanduser() if directory else layouts_dir()
    if not folder.is_absolute():
        raise ValueError(f'Folder must be an absolute path: {directory}')
    return folder


def save(doc: dict, script_text: str | dict[str, str], directory: str | None = None) -> dict:
    """Write a design's document and scripts.

    Parameters
    ----------
    doc : dict
        The design. It is normalized before it is written.
    script_text : str or dict
        The generated script, or for a stack of chips one script per chip id.
    directory : str, optional
        An absolute folder. The default folder when not given.

    Returns
    -------
    dict
        ``script_path`` and ``document_path``. A stack also reports ``chip_scripts`` and ``stack_script``.

    Notes
    -----
    A stack writes ``<name>_<chip>.py`` for each chip, and the first (bottom) chip's is reported as the script. Each
    chip script ends with the header of the stack it is part of, because a cross-section in Simulate cuts every
    chip. The stack script ``<name>.py`` (stack.stack_script) is the whole assembly for Simulate.

    Every file is written atomically, since Simulate may be loading it, and the document goes last, so a crash in
    the middle of a save keeps the design as it was.
    """
    doc = docmod.normalize(doc)
    folder = _folder(directory)
    folder.mkdir(parents=True, exist_ok=True)
    doc_path = folder / f"{doc['name']}{DOC_SUFFIX}"
    scripts = {}
    scripts_extra: dict = {}
    if isinstance(script_text, dict):
        from backend.services.layout import stack as stack_mod
        for chip, text in script_text.items():
            path = folder / f"{doc['name']}_{chip}.py"
            header = ''
            if doc.get('stack'):
                header = stack_mod.stack_header(doc, doc['name'], chip)
            if header:
                atomic.write_text(path, f"{text.rstrip()}\n\n{header}\n")
            else:
                atomic.write_text(path, text)
            scripts[chip] = str(path)
        script_path = Path(next(iter(scripts.values())))
        if doc.get('stack'):
            whole = folder / f"{doc['name']}.py"
            atomic.write_text(whole, stack_mod.stack_script(doc, doc['name']))
            scripts_extra = {'stack_script': str(whole)}
    else:
        script_path = folder / f"{doc['name']}.py"
        atomic.write_text(script_path, script_text)
    atomic.write_text(doc_path, json.dumps(doc, indent=2))
    result = {'script_path': str(script_path), 'document_path': str(doc_path)}
    if scripts:
        result['chip_scripts'] = scripts
    return {**result, **scripts_extra}


def design_name_of(path: str) -> str:
    """Return the design name for a file the user picked in a save dialog.

    The name is the file's name without .design.json, .json or .py, made a valid identifier: spaces and the like become
    underscores, and a leading digit gets one in front. It is 'design' when nothing is left.
    """
    name = Path(path).name
    for suffix in (DOC_SUFFIX, '.json', '.py'):
        if name.lower().endswith(suffix):
            name = name[: -len(suffix)]
            break
    name = re.sub(r'\W+', '_', name, flags=re.ASCII).strip('_') or 'design'
    if name[0].isdigit():
        return f'_{name}'
    return name


# Folders a design file never sits in, but which can hold tens of thousands of files (a design's simulations, AEDT
# results, meshes). The scan of a projects folder does not go into them, since a recursive walk would visit all of them.
_SKIP_DIRS = {'simulations', '__pycache__', '.git', 'node_modules', 'PersonalLib'}
_SKIP_SUFFIXES = ('.aedtresults', '_results', '_mesh', '.batchinfo')
MAX_DEPTH = 5


def _design_files(folder: Path):
    """Yield the design files under `folder`, down to MAX_DEPTH levels, skipping _SKIP_DIRS and _SKIP_SUFFIXES."""
    base = len(folder.parts)
    for root, dirs, files in os.walk(folder):
        here = Path(root)
        if len(here.parts) - base >= MAX_DEPTH:
            dirs[:] = []
        else:
            dirs[:] = [d for d in dirs if d not in _SKIP_DIRS and not d.endswith(_SKIP_SUFFIXES) and not d.startswith('.')]
        for name in files:
            if name.endswith(DOC_SUFFIX):
                yield here / name


# path -> (mtime, size, tool). A design is read again only when it has changed.
_TOOL_OF: dict[str, tuple[float, int, str | None]] = {}


def _tool_of(p: Path, st: os.stat_result) -> str | None:
    """Return the tool a design file names, from the cache when the file has not changed."""
    key = str(p)
    hit = _TOOL_OF.get(key)
    if hit and hit[0] == st.st_mtime and hit[1] == st.st_size:
        return hit[2]
    doc = json.loads(p.read_text(encoding='utf-8'))
    if not isinstance(doc, dict):
        raise ValueError('not an object')
    tool = doc.get('tool')
    _TOOL_OF[key] = (st.st_mtime, st.st_size, tool)
    return tool


def list_documents(directory: str | None = None) -> list[dict]:
    """Return the designs saved in the folder and its subfolders, newest first.

    Each is ``{name, path, tool, modified, folder}``, where `folder` is the subfolder it is in: '' for the folder
    itself, with '/' between levels. Files that cannot be read are left out.
    """
    folder = _folder(directory)
    if not folder.is_dir():
        return []
    found = []
    for path in _design_files(folder):
        try:
            found.append((path, path.stat()))
        except OSError:
            continue
    documents = []
    for path, st in sorted(found, key=lambda f: f[1].st_mtime, reverse=True):
        try:
            tool = _tool_of(path, st)
        except (OSError, ValueError):
            continue
        sub = path.parent.relative_to(folder).as_posix()
        if sub == '.':
            sub = ''
        documents.append({'name': path.name[:-len(DOC_SUFFIX)], 'path': str(path), 'tool': tool,
                          'modified': st.st_mtime, 'folder': sub})
    return documents


def load_document(path: str) -> dict:
    """Return the normalized design saved at `path`, an absolute path to a .design.json file."""
    p = Path(path).expanduser()
    if not p.is_absolute() or not p.name.endswith(DOC_SUFFIX) or not p.is_file():
        raise ValueError(f'Not a design file: {path}')
    return docmod.normalize(json.loads(p.read_text(encoding='utf-8')))


def _plain_chip_ids(doc_path: Path) -> list[str]:
    """Return the stack's chip ids from a saved design, keeping only plain names.

    A file edited by hand must not make Delete reach other .py files. An unreadable file gives no chips.
    """
    try:
        stack = json.loads(doc_path.read_text(encoding='utf-8')).get('stack') or []
    except (OSError, ValueError):
        return []
    chips = []
    for chip in stack:
        if isinstance(chip, dict) and re.fullmatch(_NAME, str(chip.get('id') or '')):
            chips.append(str(chip['id']))
    return chips


def delete_document(name: str, directory: str | None = None) -> list[str]:
    """Delete the saved design `name` and return the paths deleted.

    The design's ``<name>.design.json`` goes, with the scripts saved with it: ``<name>.py``, or one per chip of a stack,
    ``<name>_<chip>.py``. Everything else in the folder (GDS, AEDT projects, results) stays.
    """
    if not re.fullmatch(_NAME, name or ''):
        raise ValueError(f'Not a design name: {name}')
    folder = _folder(directory)
    doc_path = folder / f'{name}{DOC_SUFFIX}'
    if not doc_path.is_file():
        raise FileNotFoundError(f'There is no saved design {name} in {folder}')
    chips = _plain_chip_ids(doc_path)
    deleted = []
    for path in [doc_path, folder / f'{name}.py', *(folder / f'{name}_{c}.py' for c in chips)]:
        if path.is_file():
            path.unlink()
            deleted.append(str(path))
    return deleted


# --- templates --------------------------------------------------------------------------------------------------------

def _template_path(name: str) -> Path:
    """Return the path of template `name`, refusing a name that is not an identifier."""
    if not re.fullmatch(_NAME, name or ''):
        raise ValueError(f'A template name is letters, digits and underscores, not starting with a digit: {name!r}')
    return app_paths.templates_dir() / f'{name}{DOC_SUFFIX}'


def list_templates() -> list[dict]:
    """Return the templates sorted by name, each ``{name, tool, chips, modified}``, chips being how many."""
    folder = app_paths.templates_dir()
    if not folder.is_dir():
        return []
    templates = []
    for path in sorted(folder.glob(f'*{DOC_SUFFIX}'), key=lambda q: q.name.lower()):
        try:
            doc = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if not isinstance(doc, dict):
            continue
        templates.append({'name': path.name[:-len(DOC_SUFFIX)], 'tool': doc.get('tool'),
                          'chips': len(doc.get('stack') or []) or 1, 'modified': path.stat().st_mtime})
    return templates


class TemplateExists(FileExistsError):
    """There is a template by that name already."""


def save_template(doc: dict, name: str, overwrite: bool = False) -> str:
    """Write the normalized design as template `name` and return its path.

    Raises
    ------
    TemplateExists
        When there is a template by that name and `overwrite` is not set.
    """
    path = _template_path(name)
    if path.exists() and not overwrite:
        raise TemplateExists(f'There is a template {name} already')
    doc = docmod.normalize({**doc, 'name': name})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, indent=2) + '\n', encoding='utf-8')
    return str(path)


def load_template(name: str) -> dict:
    """Return the template's design to start a new one from. It has no name yet, so the first Save asks for one."""
    path = _template_path(name)
    if not path.is_file():
        raise FileNotFoundError(f'There is no template {name}')
    return {**docmod.normalize(json.loads(path.read_text(encoding='utf-8'))), 'name': ''}


def delete_template(name: str) -> str:
    """Delete template `name` and return its path."""
    path = _template_path(name)
    if not path.is_file():
        raise FileNotFoundError(f'There is no template {name}')
    path.unlink()
    return str(path)
