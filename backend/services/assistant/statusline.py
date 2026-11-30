"""The sidebar Claude Code's status line, run as the statusLine command of its settings (``claude_code.py``).

Claude Code passes the session's state as JSON on stdin, and one line goes back. It shows the page the user is on, the
model, how full the context is, the plan's 5-hour usage and the account. It uses the standard library only, because it
starts on every refresh.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request

DIM, RESET = '\x1b[2m', '\x1b[0m'

# How long the status line waits for the app to name the page (seconds). Claude Code refreshes it often.
_PAGE_TIMEOUT_S = 0.5


def _page(term: str | None = None) -> str:
    """Ask the app which page the session's browser tab shows, or '' when it cannot say.

    `term` is the session's id, the command's argument (``claude_code.settings_for``), because the session's
    environment has no ``QUDES_TERM``.
    """
    api = os.environ.get('QUDES_API')
    if not api or not term:
        return ''
    try:
        req = urllib.request.Request(f'{api}/api/assistant/term/{term}/line')
        # The narrow token of the hooks and the status line (scoped_token in services/local_guard.py). It opens this
        # route and the hooks' one only.
        if os.environ.get('QUDES_HOOK_TOKEN'):
            req.add_header('X-QuDeS-Token', os.environ['QUDES_HOOK_TOKEN'])
        with urllib.request.urlopen(req, timeout=_PAGE_TIMEOUT_S) as response:
            return json.loads(response.read() or b'{}').get('page', '')
    except Exception:
        return ''


def line(data: dict, page: str, account: str) -> str:
    """Build the dimmed status line from Claude Code's session state, the page and the account.

    Parts that are missing are left out.
    """
    parts = []
    if page:
        parts.append(page)
    model = (data.get('model') or {}).get('display_name')
    if model:
        parts.append(model)
    context_used = (data.get('context_window') or {}).get('used_percentage')
    if isinstance(context_used, (int, float)):
        parts.append(f'context {context_used:.0f}%')
    five_hour_used = ((data.get('rate_limits') or {}).get('five_hour') or {}).get('used_percentage')
    if isinstance(five_hour_used, (int, float)):
        parts.append(f'5 h {five_hour_used:.0f}%')
    if account:
        parts.append(account)
    return DIM + '  ·  '.join(parts) + RESET


def _account() -> str:
    """The signed-in email address, or '' when unreadable."""
    try:
        with open(os.path.join(os.environ.get('CLAUDE_CONFIG_DIR', ''), '.claude.json'), encoding='utf-8') as f:
            return (json.load(f).get('oauthAccount') or {}).get('emailAddress', '')
    except Exception:
        return ''


if __name__ == '__main__':
    try:
        data = json.loads(sys.stdin.read() or '{}')
    except ValueError:
        data = {}
    sys.stdout.write(line(data, _page(sys.argv[1] if len(sys.argv) > 1 else None), _account()))
