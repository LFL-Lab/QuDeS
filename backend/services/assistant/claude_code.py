"""Claude Code for the sidebar.

The unmodified CLI is not part of the app: the setup installs it from npm (``tools/claude_code``, ``npm ci``). It
runs in the app's own configuration folder (``CLAUDE_CONFIG_DIR``), so its login is separate from any other Claude Code on the computer,
such as the Desktop app or a ``claude`` in a terminal. Each person signs in with their own Claude account, and the app
never sees the login. The files are::

    <app>/tools/claude_code/node_modules/@anthropic-ai/claude-code-<platform>/claude(.exe)   the CLI (QUDES_CLAUDE: another)
    <app>/user_data/claude/                 its configuration: login, history, settings (QUDES_CLAUDE_DIR: elsewhere)
    <app>/user_data/claude/qudes/<id>.*.json   what one sidebar session starts with (written here, removed at its end)
    <app>/assistant/                        where it works: CLAUDE.md (imports AGENTS.md: the app), .claude/skills, .claude/agents

The panel's other agents (Codex, Gemini CLI, Grok Build, Copilot CLI) are started by ``agents.py``, which also picks
Claude Code's account (a sign-in, an API key, Bedrock or Vertex AI) on top of what :func:`prepare` sets up here.

A session starts with ``--settings`` and ``--mcp-config`` (:func:`prepare`). The settings hold the theme, the
permissions of the app's tools (read-only and undoable ones allowed, costly ones asked for), the app folder and the
designs folder as working folders (:func:`work_dirs`), the DRC rule decks and the assistant's own login denied
(:func:`deny_rules`), hooks that tell the panel when it works, waits for the user or is done, and the status line. The
MCP config names the app's MCP server (``mcp.py``) and the browser tab the session belongs to, plus SQuADDS's own MCP
server when it is installed. The working folder is marked trusted in the configuration, so the status line and the
project's settings apply.
"""
from __future__ import annotations

import importlib.util
import json
import os
import platform
import shutil
import sys
from pathlib import Path

from backend.services import app_paths, child_env
from backend.services.assistant import tools

SERVER_NAME = 'qudes'
# What Claude Code would send to Anthropic besides the conversation, turned off (code.claude.com/docs/en/data-usage).
# That is usage metrics, error reports, the /feedback (/bug) command, which uploads the conversation and keeps it five
# years, and the "How is Claude doing?" survey with its offer to upload the transcript. Auto-updates are off too,
# because the app ships the CLI.
QUIET = {'DISABLE_TELEMETRY': '1', 'DISABLE_ERROR_REPORTING': '1', 'DISABLE_FEEDBACK_COMMAND': '1', 'DISABLE_BUG_COMMAND': '1',
         'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY': '1', 'DISABLE_AUTOUPDATER': '1'}
# The app's tools answer up to 200,000 characters (mcp.py), but Claude Code drops MCP output above 25,000 tokens by
# default, which cut big design summaries, settings tables and logs. 60,000 tokens is about the app's cap.
# Claude Code also cuts each request to an HTTP MCP server at 60 s unless MCP_TOOL_TIMEOUT is set, and its idle limit
# for network servers is 5 minutes. A design rebuild or a cluster command may take longer, so both are 30 minutes
# (milliseconds).
LIMITS = {'MAX_MCP_OUTPUT_TOKENS': '60000', 'MCP_TOOL_TIMEOUT': '1800000', 'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT': '1800000'}
HOOK_EVENTS = ('SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd')
# The app's secrets, never passed to Claude Code by prepare(): the per-start token, the session's id, the reports'
# GitHub token and the hook token.
CHILD_DROP = frozenset({'QUDES_TOKEN', 'QUDES_TERM', 'QUDES_REPORT_TOKEN', 'QUDES_HOOK_TOKEN'})

# Longest string private_path() treats as a path (characters).
_MAX_PATH_CHARS = 4096
# How long Claude Code waits for the app's hook endpoint (seconds).
_HOOK_TIMEOUT_S = 10


def config_dir() -> Path:
    """Return Claude Code's configuration folder for the app (login, history, settings)."""
    return Path(os.environ.get('QUDES_CLAUDE_DIR') or app_paths.user_data_dir() / 'claude')


def workspace_dir() -> Path:
    """Return the folder the sidebar session runs in, which holds only the assistant's instructions."""
    return app_paths.ROOT / 'assistant'


def uploads_dir() -> Path:
    """Return the folder where files dropped on the panel go.

    It is in the user's data, which the assistant may read (:func:`work_dirs`), not in its configuration folder, which
    is kept from it (:func:`private_dirs`).
    """
    return app_paths.user_data_dir() / 'assistant_uploads'


def package_dir() -> Path:
    """Return the npm package folder that holds the shipped Claude Code CLI."""
    return app_paths.ROOT / 'tools' / 'claude_code'


def _platform() -> str | None:
    """The npm platform suffix of the CLI package for this computer, such as 'win32-x64', or None when unknown."""
    os_name = {'win32': 'win32', 'darwin': 'darwin', 'linux': 'linux'}.get(sys.platform)
    arch = {'amd64': 'x64', 'x86_64': 'x64', 'arm64': 'arm64', 'aarch64': 'arm64'}.get(platform.machine().lower())
    if os_name and arch:
        return f'{os_name}-{arch}'
    return None


def binary() -> Path | None:
    """Return the Claude Code executable, or None when none is found.

    ``QUDES_CLAUDE`` names one explicitly. Otherwise the app's own package is tried first, then ``claude`` on the PATH.
    """
    explicit = os.environ.get('QUDES_CLAUDE')
    if explicit:
        if Path(explicit).is_file():
            return Path(explicit)
        return None
    exe = 'claude.exe' if sys.platform == 'win32' else 'claude'
    scope_dir = package_dir() / 'node_modules' / '@anthropic-ai'
    for candidate in (scope_dir / f'claude-code-{_platform()}' / exe, scope_dir / 'claude-code' / 'bin' / exe):
        if candidate.is_file():
            return candidate
    found = shutil.which('claude')
    if found:
        return Path(found)
    return None


def mcp_base() -> str:
    """Return the main backend's URL, which serves the app's MCP server and its tools."""
    return f"http://127.0.0.1:{os.environ.get('ANSYS_SIM_WEB_PORT', '8767')}"


def sessions_base() -> str:
    """Return the URL of the server where the sessions run.

    Claude Code's hooks and the status line ask there. It is the assistant host when the launcher started one
    (``ANSYS_SIM_ASSISTANT_PORT``), else the main backend.
    """
    port = os.environ.get('ANSYS_SIM_ASSISTANT_PORT')
    if port:
        return f'http://127.0.0.1:{port}'
    return mcp_base()


def _python() -> str:
    """The backend's Python, console flavor, because the status line prints to Claude Code."""
    exe = Path(sys.executable)
    if exe.name.lower() == 'pythonw.exe' and (exe.parent / 'python.exe').is_file():
        exe = exe.parent / 'python.exe'
    return exe.as_posix()


def _rule_path(p: Path) -> str:
    """Write a folder the way Claude Code's permission rules write an absolute path.

    That is '//' followed by the POSIX form, with a Windows drive as its lower-case letter (``D:/x`` gives ``//d/x``).
    """
    posix = p.resolve().as_posix()
    if len(posix) > 1 and posix[1] == ':':
        posix = '/' + posix[0].lower() + posix[2:]
    return '/' + posix


def work_dirs() -> list[str]:
    """Return the folders the assistant works in besides its own.

    Its own folder (``assistant/``) holds only its instructions. The others are the app folder (the user's data,
    designs and simulations, custom components, the app's code), the user-data folder, and the designs folder when it
    lies elsewhere. A folder inside one already listed is left out. Read, Grep and Glob work there without a prompt, as
    in a Claude Code session started in the app.
    """
    folders: list[Path] = []
    for folder in (app_paths.ROOT, app_paths.user_data_dir(), app_paths.layouts_dir()):
        try:
            folder = folder.resolve()
        except OSError:
            continue
        if not any(folder == listed or listed in folder.parents for listed in folders):
            folders.append(folder)
    return [str(folder) for folder in folders]


def private_dirs() -> list[Path]:
    """Return what is kept from the assistant inside its working folders.

    That is the foundries' DRC rule decks (where the DRC service keeps them, and the folder the user drops them in),
    whose values must never reach an agent, the assistant's own Claude login, and the app's per-start key.
    """
    return [app_paths.drc_vault_dir(), app_paths.drc_drop_dir(), config_dir(), app_paths.user_data_dir() / '.launch-token']


def locked_files() -> list[Path]:
    """Return what the assistant may read but never change.

    That is its own instructions and settings (``assistant/CLAUDE.md``, the ``AGENTS.md`` it imports, and
    ``assistant/.claude``, where an allow rule or a hook it added would run without asking), a project MCP server list
    there, and the status line script, which runs on every refresh with no prompt.
    """
    workspace = workspace_dir()
    return [workspace / 'CLAUDE.md', workspace / 'AGENTS.md', workspace / '.claude', workspace / '.mcp.json',
            Path(__file__).with_name('statusline.py')]


def deny_rules() -> list[str]:
    """Return Claude Code deny rules: Read and Edit for each private folder, Edit for each locked file.

    Notes
    -----
    Claude Code's Edit rules also cover its other file-writing tools, Write included. A ``Write(path)`` rule never
    matches, and it makes every chat start with a warning that prints the folder's path, so none is written.
    """
    rules = []
    for folder in dict.fromkeys(_rule_path(p) for p in private_dirs()):
        for tool in ('Read', 'Edit'):
            rules += [f'{tool}({folder})', f'{tool}({folder}/**)']
    for locked in dict.fromkeys(_rule_path(p) for p in locked_files()):
        rules += [f'Edit({locked})', f'Edit({locked}/**)']
    return rules


def _under(p: Path, d: Path) -> bool:
    """True when `p` is `d` or lies inside it, compared case-insensitively where the OS is."""
    path, folder = os.path.normcase(str(p)), os.path.normcase(str(d))
    return path == folder or path.startswith(folder.rstrip('\\/') + os.sep)


def private_path(value, containing: bool = False) -> str | None:
    """Return the first string in `value` that names a path in :func:`private_dirs`, or None.

    Parameters
    ----------
    value
        A tool's input: strings, lists, tuples and dicts, searched recursively.
    containing : bool
        Also match a path that holds a private folder, such as an upload or download of a folder above it.

    Returns
    -------
    str or None
        The matching string as it was given.
    """
    if isinstance(value, dict):
        for item in value.values():
            hit = private_path(item, containing)
            if hit:
                return hit
        return None
    if isinstance(value, (list, tuple)):
        for item in value:
            hit = private_path(item, containing)
            if hit:
                return hit
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > _MAX_PATH_CHARS or '\n' in value or '\x00' in value:
        return None
    try:
        path = Path(os.path.expandvars(os.path.expanduser(value.strip().strip('"')))).resolve()
    except (OSError, RuntimeError, ValueError):
        return None
    for folder in private_dirs():
        try:
            folder = folder.resolve()
        except (OSError, RuntimeError):
            continue
        if _under(path, folder) or (containing and _under(folder, path)):
            return value
    return None


def settings_for(term_id: str, theme: str) -> dict:
    """Return the ``--settings`` of one sidebar session.

    The app's tools are all allowed here: the app itself asks the user, in the tab, before each tool with an approval
    line, and shows its exact arguments (``mcp.py``), so Claude Code does not ask a second time. The hooks report to
    the sessions' server and the status line runs ``statusline.py``, both with the narrow 'hook' token.
    """
    allow = [f'mcp__{SERVER_NAME}__{t.name}' for t in tools.TOOLS]
    ask: list[str] = []
    hook = {'type': 'http', 'url': f'{sessions_base()}/api/assistant/hook?term={term_id}', 'timeout': _HOOK_TIMEOUT_S,
            **_token_headers('hook')}
    script = (Path(__file__).with_name('statusline.py')).as_posix()
    return {
        'theme': 'light' if theme == 'light' else 'dark',
        'permissions': {'allow': allow, 'ask': ask, 'deny': deny_rules(), 'additionalDirectories': work_dirs()},
        'hooks': {event: [{'hooks': [hook]}] for event in HOOK_EVENTS},
        # The session's id goes in as an argument, because the session's environment has no QUDES_TERM (prepare).
        'statusLine': {'type': 'command', 'command': f'"{_python()}" "{script}" {_safe_id(term_id)}', 'padding': 0},
        'env': {**QUIET, **LIMITS},
        'feedbackSurveyRate': 0,
    }


def _safe_id(term_id: str) -> str:
    """The session id with everything but letters, digits, '-' and '_' removed, safe on a command line."""
    return ''.join(c for c in str(term_id) if c.isalnum() or c in '-_')


def scoped_token(purpose: str) -> str | None:
    """Return the narrow token for `purpose` ('hook' or 'mcp'), or None when the launcher set no per-start secret.

    It is ``scoped_token`` of ``services/local_guard.py``. The app's per-start secret itself is never handed to an
    agent, because the agent and what it runs could use it on every route.
    """
    from backend.services import local_guard
    return local_guard.scoped_token(purpose)


def _token_headers(purpose: str) -> dict:
    """Return ``{'headers': {'X-QuDeS-Token': ...}}`` with the narrow token for `purpose`, or {} without a secret."""
    scoped_value = scoped_token(purpose)
    if scoped_value:
        return {'headers': {'X-QuDeS-Token': scoped_value}}
    return {}


SQUADDS_SERVER = 'squadds'


def squadds_server() -> dict | None:
    """Return the MCP server entry for SQuADDS's own server, or None when it is not installed.

    ``squadds-mcp`` comes with the ``squadds[mcp]`` extra. It offers the SQuADDS design database, capacitance from a
    GDS and SQuADDS's other tools. It runs as a stdio server with the backend's Python environment and SQuADDS's caches
    in the app's folder (``child_env`` in ``services/squadds/store.py``). It is online, because it reads the SQuADDS
    database from Hugging Face when it starts.

    Notes
    -----
    Its tools are not pre-allowed. Claude Code asks the person before each one is first used, because some send data
    out (the ``contribute_*`` tools and the hosted model).
    """
    exe = Path(sys.executable).parent / ('squadds-mcp.exe' if os.name == 'nt' else 'squadds-mcp')
    # The program is installed with SQuADDS even without the extra, but then it stops at once for want of `mcp`.
    if not exe.is_file() or importlib.util.find_spec('mcp') is None:
        return None
    from backend.services.squadds import store

    # Only what a process needs to start, plus the SQuADDS folders, and never the whole environment, because this
    # entry is written to disk. Claude Code may add `env` to its own environment or use it alone.
    system = {k: os.environ[k] for k in _SYSTEM_ENV if k in os.environ}
    # The server loads the SQuADDS database from Hugging Face when it starts, into the app's folder, not the profile.
    online = {'HF_HUB_OFFLINE': '0', 'HF_DATASETS_OFFLINE': '0'}
    return {'type': 'stdio', 'command': str(exe), 'args': [], 'env': {**system, **store.child_env({}), **online}}


_SYSTEM_ENV = ('PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
               'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'HOME', 'LANG')


def mcp_config_for(tab_id: str, workspace: str) -> dict:
    """Return the ``--mcp-config`` of one sidebar session.

    That is the app's MCP server, told the session's tab and workspace and given the narrow 'mcp' token, and SQuADDS's
    own server when it is installed.
    """
    headers = {'X-QuDeS-Tab': tab_id, 'X-QuDeS-Workspace': workspace, **_token_headers('mcp').get('headers', {})}
    servers = {SERVER_NAME: {'type': 'http', 'url': f'{mcp_base()}/mcp', 'headers': headers}}
    squadds = squadds_server()
    if squadds:
        servers[SQUADDS_SERVER] = squadds
    return {'mcpServers': servers}


def trust_workspace() -> None:
    """Mark the working folder trusted in the configuration's ``.claude.json``.

    That file is Claude Code's own record of trusted folders. Once marked, the folder is not asked about on first start
    and the status line runs. An unreadable file is left alone, so the user's configuration never breaks.
    """
    cfg_file = config_dir() / '.claude.json'
    try:
        cfg = json.loads(cfg_file.read_text(encoding='utf-8')) if cfg_file.is_file() else {}
    except (OSError, ValueError):
        return
    projects = cfg.setdefault('projects', {})
    workspace = workspace_dir().resolve()
    changed = False
    for key in {workspace.as_posix(), str(workspace)}:
        entry = projects.setdefault(key, {})
        if not entry.get('hasTrustDialogAccepted'):
            entry['hasTrustDialogAccepted'] = True
            changed = True
    if changed:
        cfg_file.parent.mkdir(parents=True, exist_ok=True)
        cfg_file.write_text(json.dumps(cfg, indent=2), encoding='utf-8')


def session_files(term_id: str) -> tuple[Path, Path]:
    """Return the settings and MCP config files of one sidebar session."""
    folder = config_dir() / 'qudes'
    return folder / f'{term_id}.settings.json', folder / f'{term_id}.mcp.json'


def prepare(term_id: str, tab_id: str, workspace: str, theme: str = 'dark', resume: str | None = None) -> tuple[list[str], dict, str]:
    """Write a sidebar session's files and return how to start it.

    Parameters
    ----------
    term_id : str
        The session's id.
    tab_id, workspace : str
        The browser tab the session belongs to, and its workspace.
    theme : str
        'light' or 'dark'.
    resume : str, optional
        'last' (``--continue``), 'pick' (the ``--resume`` picker), a Claude Code session id (``--resume <id>``, that
        conversation) or None for a new chat.

    Returns
    -------
    tuple of (list of str, dict, str)
        The argv, the environment and the working folder.

    Raises
    ------
    FileNotFoundError
        When Claude Code is not installed in the app.
    """
    exe = binary()
    if exe is None:
        raise FileNotFoundError('Claude Code is not installed in the app (tools/claude_code). Run the app setup again.')
    settings, mcp_cfg = session_files(term_id)
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.write_text(json.dumps(settings_for(term_id, theme), indent=2), encoding='utf-8')
    mcp_cfg.write_text(json.dumps(mcp_config_for(tab_id, workspace), indent=2), encoding='utf-8')
    trust_workspace()
    argv = [str(exe), '--settings', str(settings), '--mcp-config', str(mcp_cfg)]
    if resume == 'last':
        argv.append('--continue')
    elif resume == 'pick':
        argv.append('--resume')
    elif resume:
        argv += ['--resume', resume]
    env = _child_env(tab_id)
    workspace_dir().mkdir(parents=True, exist_ok=True)
    return argv, env, str(workspace_dir())


def _child_env(tab_id: str) -> dict:
    """The environment of a sidebar session.

    Only the person's own Claude login in this configuration is used. Nothing of another Claude in the environment is
    passed on: no API key or provider, and none of what a Claude Code that started the app passes to its children (its
    account, session, OAuth token), so every CLAUDE* and ANTHROPIC* variable goes. None of the app's secrets
    (``CHILD_DROP``) are passed either, because what Claude Code runs (an approved Bash command) could use the app's
    token on every route, or its own session id to reach its terminal. The status line gets the narrow 'hook' token
    (``services/local_guard.py``), which opens nothing else. Other providers' keys, the SSH agent and anything named
    like a secret stay out too (``child_env``).
    """
    env = child_env.clean_env()  # also drops every CLAUDE* / ANTHROPIC* variable and CHILD_DROP
    env.update(QUIET)
    env.update(LIMITS)
    env.update({'CLAUDE_CONFIG_DIR': str(config_dir()), 'TERM': 'xterm-256color', 'COLORTERM': 'truecolor',
                'QUDES_TAB': tab_id, 'QUDES_API': sessions_base()})
    hook_token = scoped_token('hook')
    if hook_token:
        env['QUDES_HOOK_TOKEN'] = hook_token
    return env


def cleanup(term_id: str) -> None:
    """Remove a sidebar session's files."""
    for p in session_files(term_id):
        try:
            p.unlink(missing_ok=True)
        except OSError:
            # Already being deleted (Windows: access denied). A stop and the session's own end both clean up.
            pass


def account() -> dict:
    """Return the signed-in account as the configuration records it.

    Returns
    -------
    dict
        The email address, organization and display name, or {} when nobody is signed in or the file is unreadable.
    """
    try:
        cfg = json.loads((config_dir() / '.claude.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    oauth_account = cfg.get('oauthAccount') or {}
    return {k: oauth_account[k] for k in ('emailAddress', 'organizationName', 'displayName')
            if isinstance(oauth_account.get(k), str)}
