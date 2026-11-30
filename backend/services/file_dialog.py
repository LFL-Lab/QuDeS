"""Native file and folder dialogs, shown on the machine running the backend.

The browser's own ``<input type=file>`` only hands over file contents. A design script has to run from its real
location, because it imports sibling modules such as my_qubit.py, so the backend asks the OS for the real
path.

How the dialog is shown depends on the OS (see ``_backend``):

Windows
    Tk in this process. Because of Windows' foreground lock, a dialog opened by a background process such as this
    server normally lands behind the browser. So it is parented to a tiny invisible topmost Tk window that is forced
    to the foreground first, with the usual fake Alt keypress trick.
macOS
    AppKit windows may only be opened from a process's main thread, and FastAPI runs these calls on a thread pool, so
    Tk here would abort the backend. Instead ``osascript`` shows the system's own choose file, folder or file name
    dialog in a process of its own.
Linux
    zenity (GNOME) or kdialog (KDE) when installed, else the same Tk dialog in a child Python process. All of them need
    DISPLAY or WAYLAND_DISPLAY. Without a display there is no dialog, and NativeDialogsUnavailable says so.

Automated runs, such as the isolated e2e backend, set QUDES_NO_NATIVE_DIALOGS=1. A dialog would wait for a person, so
every picker raises NativeDialogsDisabled instead, and a test must answer the pick request itself.
"""
from __future__ import annotations

import ctypes
import json
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

_VK_MENU = 0x12  # virtual-key code of Alt
_KEYEVENTF_KEYUP = 0x0002  # keybd_event flag: the key is released

_lock = threading.Lock()
_last_dir: str | None = None


class NativeDialogsDisabled(RuntimeError):
    """Native dialogs are switched off with QUDES_NO_NATIVE_DIALOGS."""


class NativeDialogsUnavailable(RuntimeError):
    """This computer cannot show a dialog for the backend, for example no display on Linux or a dialog program failed."""


def _check_allowed(title: str) -> None:
    """Raise NativeDialogsDisabled when QUDES_NO_NATIVE_DIALOGS is set to anything but '' or '0'."""
    if os.environ.get('QUDES_NO_NATIVE_DIALOGS', '').strip() not in ('', '0'):
        raise NativeDialogsDisabled(f'Native file dialogs are off (QUDES_NO_NATIVE_DIALOGS): "{title}" was not shown.')


def _force_foreground(hwnd: int) -> None:
    """Bring window `hwnd` to the foreground on Windows.

    Windows only lets the process that received the last input take the foreground, so a fake Alt press and release
    around SetForegroundWindow lifts the lock.
    """
    if os.name != 'nt':
        return
    user32 = ctypes.windll.user32
    user32.keybd_event(_VK_MENU, 0, 0, 0)
    user32.SetForegroundWindow(hwnd)
    user32.keybd_event(_VK_MENU, 0, _KEYEVENTF_KEYUP, 0)


def existing_dir(path: str | None) -> str | None:
    """Return `path` when it is an existing folder, else None. A picker endpoint passes this as the start folder."""
    return path if path and Path(path).is_dir() else None


def _show(title: str, initial_dir: str | None, ask):
    """Show one Tk dialog in this process and return its answer.

    ``ask(filedialog, root, start_dir)`` opens the dialog, parented to a tiny invisible topmost window that is forced
    to the foreground first. The start folder is `initial_dir`, else the last one used, else the working directory.
    """
    _check_allowed(title)
    import tkinter as tk
    from tkinter import filedialog

    start_dir = initial_dir or _last_dir or str(Path.cwd())
    # Tk is not thread-safe and FastAPI runs sync endpoints on a thread pool, so dialogs are serialized and the whole
    # Tk instance is created and destroyed in this thread.
    with _lock:
        root = tk.Tk()
        try:
            root.overrideredirect(True)
            root.geometry('1x1+0+0')
            root.attributes('-alpha', 0.0)
            root.attributes('-topmost', True)
            root.update()
            try:
                _force_foreground(int(root.frame(), 16))
            except Exception:
                pass
            return ask(filedialog, root, start_dir)
        finally:
            root.destroy()


# ---------------------------------------------------------------------------------------------- dialogs in a process
def _backend() -> str:
    """Return how to show a dialog on this OS.

    'tk' in this process on Windows, 'osascript' on macOS, and 'zenity', 'kdialog' or 'tk-child' on Linux.

    Raises
    ------
    NativeDialogsUnavailable
        On Linux without DISPLAY or WAYLAND_DISPLAY.
    """
    if sys.platform == 'win32':
        return 'tk'
    if sys.platform == 'darwin':
        return 'osascript'
    if not (os.environ.get('DISPLAY') or os.environ.get('WAYLAND_DISPLAY')):
        raise NativeDialogsUnavailable('No display: the backend runs without DISPLAY / WAYLAND_DISPLAY, so it cannot show a '
                                       'file dialog. Start the app from your desktop session.')
    for program in ('zenity', 'kdialog'):
        if shutil.which(program):
            return program
    return 'tk-child'


def _patterns(filetypes: list[tuple[str, str]]) -> list[tuple[str, list[str]]]:
    """Return ``[(label, ['*.py', ...])]`` for Tk-style file types, without the catch-all patterns."""
    patterns = []
    for label, pattern_text in filetypes:
        globs = [glob for glob in pattern_text.split() if glob not in ('*', '*.*')]
        if globs:
            patterns.append((label, globs))
    return patterns


def _run_dialog(cmd: list[str], cancel_codes: tuple[int, ...] = (1,), stdin: str | None = None) -> str | None:
    """Run a dialog program and return what it printed, without the final newline, or None when canceled.

    Raises
    ------
    NativeDialogsUnavailable
        If the program cannot start or exits with a code that is neither 0 nor in `cancel_codes`.
    """
    try:
        proc = subprocess.run(cmd, input=stdin, capture_output=True, text=True, encoding='utf-8', errors='replace')
    except OSError as exc:
        raise NativeDialogsUnavailable(f'Could not start {cmd[0]}: {exc}') from exc
    if proc.returncode == 0:
        return proc.stdout.rstrip('\r\n')
    if proc.returncode in cancel_codes:
        return None
    raise NativeDialogsUnavailable(f'{Path(cmd[0]).name} failed ({proc.returncode}): {proc.stderr.strip()[-400:]}')


def _lines(out: str) -> list[str]:
    """Split a dialog's output into its non-empty lines."""
    return [line for line in out.split('\n') if line]


def _ask_zenity(req: dict) -> str | list[str] | None:
    """Show the requested dialog with zenity."""
    start = req['start_dir'].rstrip('/') + '/'
    cmd = ['zenity', '--file-selection', f'--title={req["title"]}']
    if req['kind'] == 'folder':
        cmd += ['--directory', f'--filename={start}']
    else:
        if req['kind'] == 'save':
            cmd += ['--save', f'--filename={start}{req["save_as"]}']
            if req['confirm_overwrite']:
                cmd.append('--confirm-overwrite')
        else:
            cmd.append(f'--filename={start}')
        if req['kind'] == 'open_multi':
            cmd += ['--multiple', '--separator=\n']
        for label, globs in _patterns(req['filetypes']):
            cmd.append(f'--file-filter={label} | {" ".join(globs)}')
        cmd.append('--file-filter=All files | *')
    out = _run_dialog(cmd)
    if out is None:
        return None
    return _lines(out) if req['kind'] == 'open_multi' else out


def _ask_kdialog(req: dict) -> str | list[str] | None:
    """Show the requested dialog with kdialog."""
    start = req['start_dir']
    filters = [f'{" ".join(globs)}|{label}' for label, globs in _patterns(req['filetypes'])]
    filt = '\n'.join(filters + ['*|All files'])
    cmd = ['kdialog', '--title', req['title']]
    if req['kind'] == 'folder':
        cmd += ['--getexistingdirectory', start]
    elif req['kind'] == 'save':
        cmd += ['--getsavefilename', str(Path(start) / req['save_as']), filt]
    elif req['kind'] == 'open_multi':
        cmd += ['--getopenfilename', start, filt, '--multiple', '--separate-output']
    else:
        cmd += ['--getopenfilename', start, filt]
    out = _run_dialog(cmd)
    if out is None:
        return None
    return _lines(out) if req['kind'] == 'open_multi' else out


# AppleScript that gets the request's strings as its arguments (``on run argv``), so no user text is ever quoted into
# the script itself.
_LOC = 'with prompt (item 1 of argv) default location (POSIX file (item 2 of argv))'
_APPLESCRIPT = {
    'open': ['on run argv', 'set types to {}', 'repeat with i from 3 to count of argv',
             'set end of types to item i of argv', 'end repeat',
             'if types is {} then', f'set f to choose file {_LOC}',
             'else', f'set f to choose file {_LOC} of type types', 'end if',
             'return POSIX path of f', 'end run'],
    'open_multi': ['on run argv', f'set fs to choose file {_LOC} with multiple selections allowed', 'set out to ""',
                   'repeat with f in fs', 'set out to out & POSIX path of f & linefeed', 'end repeat',
                   'return out', 'end run'],
    'save': ['on run argv', f'set f to choose file name {_LOC} default name (item 3 of argv)',
             'return POSIX path of f', 'end run'],
    'folder': ['on run argv', f'set f to choose folder {_LOC}', 'return POSIX path of f', 'end run'],
}


def _ask_osascript(req: dict) -> str | list[str] | None:
    """Show the requested dialog with osascript on macOS."""
    kind = req['kind']
    cmd = ['osascript']
    for line in _APPLESCRIPT[kind]:
        cmd += ['-e', line]
    cmd += [req['title'], req['start_dir']]
    if kind == 'save':
        cmd.append(req['save_as'])
    elif kind == 'open':
        # macOS shows only files with these extensions. Its dialog has no "All files" choice.
        extensions = set()
        for _, globs in _patterns(req['filetypes']):
            for glob in globs:
                if glob.startswith('*.'):
                    extensions.add(glob[2:])
        cmd += sorted(extensions)
    try:
        out = _run_dialog(cmd, cancel_codes=())
    except NativeDialogsUnavailable as exc:
        if '-128' in str(exc):  # AppleScript error -128 is "User canceled."
            return None
        raise
    if out is None:
        return None
    if kind == 'open_multi':
        return _lines(out)
    if kind == 'folder' and out != '/':
        return out.rstrip('/')
    return out


# The Tk dialog in a child Python, for Linux without zenity or kdialog. The request goes in on stdin and the answer
# comes back as JSON on stdout.
_TK_CHILD = r"""
import json, os, sys
req = json.loads(sys.stdin.read())
import tkinter as tk
from tkinter import filedialog
root = tk.Tk()
root.withdraw()
root.attributes('-topmost', True)
kinds = [tuple(k) for k in req['filetypes']] + [('All files', '*')]
kw = dict(parent=root, title=req['title'], initialdir=req['start_dir'])
k = req['kind']
if k == 'folder':
    out = filedialog.askdirectory(mustexist=False, **kw)
elif k == 'save':
    out = filedialog.asksaveasfilename(filetypes=kinds, initialfile=req['save_as'],
                                       defaultextension=os.path.splitext(req['save_as'])[1] or None,
                                       confirmoverwrite=req['confirm_overwrite'], **kw)
elif k == 'open_multi':
    out = list(filedialog.askopenfilenames(**kw))
else:
    out = filedialog.askopenfilename(filetypes=kinds, **kw)
root.destroy()
print(json.dumps(out or None))
"""


def _ask_tk_child(req: dict) -> str | list[str] | None:
    """Show the requested dialog with Tk in a child Python process."""
    out = _run_dialog([sys.executable, '-c', _TK_CHILD], cancel_codes=(), stdin=json.dumps(req))
    try:
        return json.loads(out or 'null')
    except ValueError as exc:
        raise NativeDialogsUnavailable(f'The Tk file dialog answered something unexpected: {out[-200:]!r}') from exc


_ASK = {'zenity': _ask_zenity, 'kdialog': _ask_kdialog, 'osascript': _ask_osascript, 'tk-child': _ask_tk_child}


def _external(backend: str, title: str, initial_dir: str | None, **req) -> str | list[str] | None:
    """Show one dialog through another process (macOS, Linux), one at a time like the Tk ones.

    The start folder is `initial_dir`, else the last one used, else the working directory. `req` holds the request
    fields (``kind``, ``filetypes``, ``save_as``, ``confirm_overwrite``) that differ from the defaults.
    """
    start_dir = initial_dir or _last_dir or str(Path.cwd())
    with _lock:
        return _ASK[backend]({'title': title, 'start_dir': start_dir, 'filetypes': [], 'save_as': '',
                              'confirm_overwrite': True, **req})


# ---------------------------------------------------------------------------------------------- what the app calls
def pick_python_file(initial_dir: str | None = None) -> str | None:
    """Ask for a Qiskit Metal design script.

    Blocks until the user picks a .py file, returning its absolute path, or cancels, returning None.
    """
    return pick_file('Import Qiskit Metal design script', [('Python files', '*.py')], initial_dir)


def pick_file(title: str, filetypes: list[tuple[str, str]], initial_dir: str | None = None, save_as: str | None = None,
              confirm_overwrite: bool = True) -> str | None:
    """Show a native open dialog for any file type.

    Parameters
    ----------
    title : str
        The dialog's title.
    filetypes : list of (str, str)
        Tk-style ``(label, patterns)`` pairs, such as ``('Python files', '*.py')``. An "All files" choice is added.
    initial_dir : str, optional
        The start folder. The last folder used is the fallback.
    save_as : str, optional
        A suggested file name. With it the dialog is a "save as" dialog, and the file need not exist.
    confirm_overwrite : bool
        Whether a "save as" dialog asks before replacing an existing file.

    Returns
    -------
    str or None
        The absolute path, or None when the user cancels.

    Raises
    ------
    NativeDialogsDisabled
        If QUDES_NO_NATIVE_DIALOGS is set.
    NativeDialogsUnavailable
        If this computer cannot show a dialog.
    """
    global _last_dir

    _check_allowed(title)
    backend = _backend()
    if backend == 'tk':
        def ask(filedialog, root, start_dir):
            kinds = [*filetypes, ('All files', '*.*')]
            if save_as:
                return filedialog.asksaveasfilename(parent=root, title=title, initialdir=start_dir, filetypes=kinds,
                                                    initialfile=save_as, defaultextension=Path(save_as).suffix or None,
                                                    confirmoverwrite=confirm_overwrite)
            return filedialog.askopenfilename(parent=root, title=title, initialdir=start_dir, filetypes=kinds)

        path = _show(title, initial_dir, ask)
    else:
        path = _external(backend, title, initial_dir, kind='save' if save_as else 'open',
                         filetypes=[list(t) for t in filetypes], save_as=save_as or '',
                         confirm_overwrite=confirm_overwrite)
    if not path:
        return None
    resolved = str(Path(path).resolve())
    _last_dir = str(Path(resolved).parent)
    return resolved


def pick_save_file(title: str, filetypes: list[tuple[str, str]], initial_dir: str | None = None,
                   name: str = 'layout.gds', confirm_overwrite: bool = True) -> str | None:
    """Show a native "save as" dialog suggesting `name`, and return the absolute path or None.

    With ``confirm_overwrite=False`` the "replace?" question is left to the caller.
    """
    return pick_file(title, filetypes, initial_dir, save_as=name, confirm_overwrite=confirm_overwrite)


def pick_folder(title: str, initial_dir: str | None = None) -> str | None:
    """Show a native choose-a-folder dialog, and return the absolute path or None."""
    global _last_dir
    _check_allowed(title)
    backend = _backend()
    if backend == 'tk':
        path = _show(title, initial_dir, lambda filedialog, root, start_dir: filedialog.askdirectory(
            parent=root, title=title, initialdir=start_dir, mustexist=False))
    else:
        path = _external(backend, title, initial_dir, kind='folder')
    if not path:
        return None
    resolved = str(Path(path).resolve())
    _last_dir = resolved
    return resolved


def pick_files(title: str, initial_dir: str | None = None) -> list[str]:
    """Show a native open dialog for several files of any type, and return their absolute paths.

    The list is empty when the user cancels.
    """
    global _last_dir
    _check_allowed(title)
    backend = _backend()
    if backend == 'tk':
        paths = _show(title, initial_dir, lambda filedialog, root, start_dir: filedialog.askopenfilenames(
            parent=root, title=title, initialdir=start_dir))
    else:
        paths = _external(backend, title, initial_dir, kind='open_multi') or []
    resolved = [str(Path(p).resolve()) for p in paths]
    if resolved:
        _last_dir = str(Path(resolved[0]).parent)
    return resolved
