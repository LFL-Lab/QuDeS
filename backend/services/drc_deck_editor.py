"""A small editor for an encrypted rule deck. The packaging `drc-edit` scripts (`.ps1`, `.sh`) run it with the service's Python, as an
administrator. The deck is decrypted into this window's memory only, never into a file, so no editor's autosave or
recent-files list keeps a copy. It is checked on Save (drc.validate_deck) and encrypted again with the same passphrase.

    python -m backend.services.drc_deck_editor <deck.qdeck>      passphrase on stdin (first line)

Exit code: 0 saved, 3 closed without a change, 1 an error (wrong passphrase, unreadable file).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from backend.services import drc_crypt


def main(argv: list[str]) -> int:
    """Open the deck named in `argv` in the editor window and return the exit code (see the module docstring)."""
    if len(argv) != 1:
        print(__doc__.split('\n\n')[1], file=sys.stderr)
        return 1
    path = Path(argv[0])
    passphrase = drc_crypt.read_passphrase()
    try:
        data = path.read_bytes()
        label = drc_crypt.label_of(data)
        text = drc_crypt.decrypt(data, passphrase).decode('utf-8')
    except (OSError, ValueError) as exc:
        print(exc, file=sys.stderr)
        return 1

    import tkinter as tk
    from tkinter import messagebox

    from backend.services import drc

    state = {'saved': False}
    root = tk.Tk()
    root.title(f'{label or path.stem} - DRC rules (encrypted: {path.name})')
    root.geometry('1100x750')
    bar = tk.Frame(root)
    bar.pack(side='top', fill='x')
    box = tk.Text(root, wrap='none', undo=True, font=('Consolas', 10))
    ys = tk.Scrollbar(root, command=box.yview)
    xs = tk.Scrollbar(root, orient='horizontal', command=box.xview)
    box.configure(yscrollcommand=ys.set, xscrollcommand=xs.set)
    ys.pack(side='right', fill='y')
    xs.pack(side='bottom', fill='x')
    box.pack(side='left', fill='both', expand=True)
    from backend.services import drc_deck

    short = drc_deck.short_text(text)  # the rule language: one sentence per rule, each layer named once
    box.insert('1.0', short)
    box.edit_modified(short != text)  # a deck shown in the rule language for the first time: Save keeps it
    note = tk.Label(bar, text='Edits stay in this window until Save; the file on disk is only ever the encrypted deck.'
                    + ('' if short == text else ' Shown in the rule language: Save keeps it.')
                    + ' "checks" at the top shows how every check is written (the app rewrites it).')

    def save() -> None:
        """Validate the text and write it back encrypted, through a temporary file next to the deck."""
        new = box.get('1.0', 'end-1c')
        try:
            deck = drc.validate_deck(json.loads(new))
        except ValueError as exc:
            messagebox.showerror('Not saved', f'The deck cannot be used:\n\n{exc}', parent=root)
            return
        try:
            tmp = path.with_name(path.name + '.new')
            # The recovery copy is for the installed recovery key, else for the one the deck had, so it is never
            # dropped.
            recovery = drc_crypt.installed_recovery_public() or drc_crypt.recovery_public_of(data)
            tmp.write_bytes(drc_crypt.encrypt(new.encode('utf-8'), passphrase, str(deck['name'] or label), recovery))
            tmp.replace(path)
        except (OSError, ValueError) as exc:
            messagebox.showerror('Not saved', str(exc), parent=root)
            return
        state['saved'] = True
        box.edit_modified(False)
        note.configure(text=f'Saved (encrypted): {deck["name"]}, {len(deck["rules"])} rules.')

    def close() -> None:
        """Close the window, asking first when there are unsaved changes."""
        if box.edit_modified() and not messagebox.askyesno('Close', 'Close without saving the changes?', parent=root):
            return
        root.destroy()

    tk.Button(bar, text='Save', command=save).pack(side='left', padx=4, pady=4)
    tk.Button(bar, text='Close', command=close).pack(side='left', padx=4, pady=4)
    note.pack(side='left', padx=8)
    root.bind('<Control-s>', lambda _e: save())
    root.protocol('WM_DELETE_WINDOW', close)
    root.mainloop()
    return 0 if state['saved'] else 3


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
