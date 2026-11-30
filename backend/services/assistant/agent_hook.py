"""Hook script an Assistant panel agent runs at its hook events (``agents.py`` writes the hook settings).

It tells the panel's session (``POST /api/assistant/hook``) what the agent is doing, in the event names Claude Code's
own hooks use: UserPromptSubmit (working), Notification (it needs the user), Stop (done), SessionStart and SessionEnd.
The payload carries the agent's own conversation id, which is what reopening the conversation takes.

    python agent_hook.py <harness> [<event>] [<json>]

The session comes from the environment the agent passes on (``QUDES_TERM``, ``QUDES_API``, ``QUDES_HOOK_TOKEN``). The
event's JSON is on stdin, or in the last argument (Codex's ``notify``).

The script always exits 0 and prints ``{}``, because Gemini CLI reads a hook's stdout as JSON. A hook never blocks or
changes what the agent does. It uses the standard library only, since it runs fresh each time.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request

# Each agent's event names, mapped to Claude Code's.
EVENTS = {
    'codex': {'agent-turn-complete': 'Stop', 'approval-requested': 'Notification'},
    'gemini': {'SessionStart': 'SessionStart', 'BeforeAgent': 'UserPromptSubmit', 'AfterAgent': 'Stop',
               'Notification': 'Notification', 'SessionEnd': 'SessionEnd'},
    'copilot': {'sessionStart': 'SessionStart', 'userPromptSubmitted': 'UserPromptSubmit', 'notification': 'Notification',
                'agentStop': 'Stop', 'sessionEnd': 'SessionEnd'},
    'grok': {'SessionStart': 'SessionStart', 'UserPromptSubmit': 'UserPromptSubmit', 'Notification': 'Notification',
             'Stop': 'Stop', 'SessionEnd': 'SessionEnd'},
}
_POST_TIMEOUT_S = 3  # a hook must return quickly whether or not the app answers


def _first(d: dict, *keys: str) -> str:
    """Return the first non-empty string or integer among `keys` of `d` as text, or ''."""
    for key in keys:
        value = d.get(key)
        if isinstance(value, (str, int)) and str(value):
            return str(value)
    return ''


def translate(harness: str, event: str, data: dict) -> dict | None:
    """Turn an agent's hook event into the payload ``terminal.hook()`` reads.

    Parameters
    ----------
    harness : str
        How the agent is started ('codex', 'gemini', 'copilot', 'grok').
    event : str
        The event name from the command line, or '' to take it from `data`.
    data : dict
        The event's JSON.

    Returns
    -------
    dict or None
        The payload in Claude Code's terms, or None when there is nothing to tell.
    """
    name = event or _first(data, 'hook_event_name', 'hookEventName', 'type')
    canonical = EVENTS.get(harness, {}).get(name)
    if canonical is None:
        return None
    payload = {'hook_event_name': canonical,
               'session_id': _first(data, 'session_id', 'sessionId', 'thread-id', 'thread_id')}
    if canonical == 'UserPromptSubmit':
        payload['prompt'] = _first(data, 'prompt', 'initialPrompt')
    if canonical == 'Notification':
        kind = _first(data, 'notification_type', 'notificationType', 'type').lower()
        payload['notification_type'] = 'idle_prompt' if 'idle' in kind else 'permission_prompt'
        payload['message'] = _first(data, 'message', 'title') or 'The agent needs your answer'
    return payload


def _read_event(argv: list[str]) -> tuple[str, str]:
    """Return the event name and the raw event JSON from the command line, or the JSON from stdin."""
    event = ''
    if len(argv) > 2 and not argv[2].lstrip().startswith('{'):
        event = argv[2]
    raw = ''
    if len(argv) > 2 and argv[-1].lstrip().startswith('{'):
        raw = argv[-1]
    if not raw and not sys.stdin.isatty():
        raw = sys.stdin.read()
    return event, raw


def _post(payload: dict, term: str, api: str) -> None:
    """Send `payload` to the panel's session `term` at the app `api`."""
    headers = {'Content-Type': 'application/json'}
    if os.environ.get('QUDES_HOOK_TOKEN'):  # the narrow hook token (services/local_guard.py scoped_token)
        headers['X-QuDeS-Token'] = os.environ['QUDES_HOOK_TOKEN']
    request = urllib.request.Request(f'{api}/api/assistant/hook?term={term}', data=json.dumps(payload).encode(),
                                     headers=headers)
    urllib.request.urlopen(request, timeout=_POST_TIMEOUT_S).read()


def main(argv: list[str]) -> int:
    """Report one hook event to the panel. Always prints ``{}`` and returns 0."""
    try:
        harness = argv[1] if len(argv) > 1 else ''
        event, raw = _read_event(argv)
        try:
            data = json.loads(raw) if raw.strip() else {}
        except ValueError:
            data = {}
        payload = translate(harness, event, data if isinstance(data, dict) else {})
        term, api = os.environ.get('QUDES_TERM'), os.environ.get('QUDES_API')
        if payload and term and api:
            _post(payload, term, api)
    except Exception:  # noqa: BLE001, S110 - never disturb the agent
        pass
    print('{}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
