"""The coding agents the Assistant panel can run.

Each one is the vendor's own command-line agent, unmodified, in a terminal of the sidebar (``terminal.py``). It drives
the app through the app's MCP server (``mcp.py``), so every agent gets the same tools. Each person signs in with the
account they want inside the agent (a personal, team or enterprise plan), or gives the app an API key or a cloud
provider for it (billed by usage). The app never sees a login.

    agent        command-line agent (npm package)            its home here                      account choices
    claude       Claude Code (@anthropic-ai/claude-code)     user_data/claude (claude_code.py)   Claude sign-in, API key, Bedrock, Vertex AI
    chatgpt      Codex CLI (@openai/codex)                   user_data/agents/chatgpt (CODEX_HOME)  ChatGPT sign-in, API key, Azure OpenAI
    gemini       Gemini CLI (@google/gemini-cli)             user_data/agents/gemini (GEMINI_CLI_HOME)  Google sign-in, API key, Vertex AI
    grok         Grok Build (@xai-official/grok)             user_data/agents/grok (GROK_HOME)   xAI sign-in, API key
    copilot      GitHub Copilot CLI (@github/copilot)        user_data/agents/copilot (COPILOT_HOME)  GitHub sign-in, fine-grained token
    perplexity   Codex CLI on Perplexity's Agent API         user_data/agents/perplexity (CODEX_HOME)  Perplexity API key
    other        Codex CLI on any Responses-compatible API   user_data/agents/other (CODEX_HOME)  base URL + key + model

Every agent is installed when the user asks for it. Claude Code (``tools/claude_code``) is one of the app's optional
tools (backend/services/optional_tools.py); for the others ``install()`` runs ``npm ci`` in ``tools/agents/<package>``, pinned by its ``package-lock.json``, so nothing of theirs
ships with the app. Perplexity has no command-line agent of its own. Its Agent API speaks OpenAI's Responses API, so
Codex CLI runs it as a model provider, like any other such endpoint.

Every agent gets the following, where the agent allows it:

- the app's MCP server, with headers naming its browser tab, workspace and agent. ``mcp.py`` asks the user in the app
  before every costly tool, whichever agent or client calls it;
- the app's instructions (``assistant/AGENTS.md``);
- no telemetry and no self-update;
- hooks that tell the panel when it works and when it is done (``agent_hook.py``).

The environment an agent starts with carries no other agent's or vendor's keys, only the chosen account's. A key in the
user's own environment would otherwise silently replace the account chosen here.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from backend.services import app_paths, child_env
from backend.services.assistant import claude_code, secrets_store, tools

SERVER = claude_code.SERVER_NAME

_NPM_TIMEOUT_S = 900  # npm ci downloads the whole agent package
_NPM_OUTPUT_CHARS = 2000  # the tail of npm's output the panel shows
_MCP_TOOL_TIMEOUT_S = 600  # a simulation tool can run for minutes
_AZURE_API_VERSION = '2025-04-01-preview'


# --- the registry ----------------------------------------------------------------------------------------------------

@dataclass(frozen=True)
class Field:
    """One value an account needs, as the panel asks for it."""

    key: str  # the environment variable the agent reads (or a setting this module turns into one)
    label: str
    secret: bool = False
    required: bool = True
    placeholder: str = ''
    default: str = ''


@dataclass(frozen=True)
class Account:
    """One way to pay for an agent: a sign-in, an API key or a cloud provider."""

    id: str
    label: str
    note: str
    fields: tuple[Field, ...] = ()


@dataclass(frozen=True)
class Agent:
    """One coding agent the panel can run."""

    id: str
    label: str  # what the panel calls it
    cli: str  # the command-line agent it runs
    package: str  # tools/agents/<package> (claude: tools/claude_code)
    accounts: tuple[Account, ...]
    harness: str  # how it is started: 'claude' | 'codex' | 'gemini' | 'grok' | 'copilot'
    terms: str = ''  # where the vendor's terms are


SIGN_IN = 'subscription'

AGENTS: tuple[Agent, ...] = (
    Agent('claude', 'Claude', 'Claude Code', 'claude_code', (
        Account(SIGN_IN, 'Claude account (sign in in the chat)',
                'Claude Pro, Max, Team or Enterprise, or an Anthropic Console account billed by usage: '
                'Claude Code asks the first time (/login switches).'),
        Account('api_key', 'Anthropic API key', 'Billed by usage on the API key\'s Anthropic organization.',
                (Field('ANTHROPIC_API_KEY', 'API key', secret=True, placeholder='sk-ant-...'),)),
        Account('bedrock', 'Amazon Bedrock',
                'Your AWS account; credentials from the AWS CLI profile (or the usual AWS variables).',
                (Field('AWS_REGION', 'AWS region', placeholder='us-east-1'),
                 Field('AWS_PROFILE', 'AWS profile', required=False, placeholder='default'))),
        Account('vertex', 'Google Vertex AI',
                'Your Google Cloud project; credentials from gcloud (application default credentials).',
                (Field('ANTHROPIC_VERTEX_PROJECT_ID', 'Project id'),
                 Field('CLOUD_ML_REGION', 'Region', placeholder='us-east5'))),
    ), 'claude', 'https://www.anthropic.com/legal'),
    Agent('chatgpt', 'ChatGPT', 'Codex CLI', 'codex', (
        Account(SIGN_IN, 'ChatGPT account (sign in in the chat)',
                'ChatGPT Plus, Pro, Business, Edu or Enterprise: Codex asks the first time.'),
        Account('api_key', 'OpenAI API key', 'Billed by usage on the key\'s OpenAI project.',
                (Field('OPENAI_API_KEY', 'API key', secret=True, placeholder='sk-...'),
                 Field('MODEL', 'Model', required=False, placeholder='(Codex default)'))),
        Account('azure', 'Azure OpenAI', 'Your Azure OpenAI resource; the model is its deployment name.',
                (Field('BASE_URL', 'Endpoint', placeholder='https://<resource>.openai.azure.com/openai'),
                 Field('AZURE_OPENAI_API_KEY', 'API key', secret=True), Field('MODEL', 'Deployment'),
                 Field('API_VERSION', 'API version', required=False, default=_AZURE_API_VERSION))),
    ), 'codex', 'https://openai.com/policies'),
    Agent('gemini', 'Gemini', 'Gemini CLI', 'gemini', (
        Account(SIGN_IN, 'Google account (sign in in the chat)',
                'A personal Google account (Google AI Pro / Ultra) or a Workspace / Gemini Code Assist license; '
                'an organization account needs its Google Cloud project.',
                (Field('GOOGLE_CLOUD_PROJECT', 'Google Cloud project (organization accounts)', required=False),)),
        Account('api_key', 'Gemini API key', 'Billed by usage (Google AI Studio key).',
                (Field('GEMINI_API_KEY', 'API key', secret=True),)),
        Account('vertex', 'Google Vertex AI',
                'Your Google Cloud project; credentials from gcloud (application default credentials) or an API key.',
                (Field('GOOGLE_CLOUD_PROJECT', 'Project id'),
                 Field('GOOGLE_CLOUD_LOCATION', 'Region', placeholder='us-central1'),
                 Field('GOOGLE_API_KEY', 'Vertex API key (instead of gcloud)', secret=True, required=False))),
    ), 'gemini', 'https://policies.google.com/terms'),
    Agent('grok', 'Grok', 'Grok Build', 'grok', (
        Account(SIGN_IN, 'xAI account (sign in in the chat)',
                'SuperGrok, X Premium+ or a team / enterprise plan: '
                'Grok asks you to sign in (in your browser) the first time.'),
        Account('api_key', 'xAI API key', 'Billed by usage on the xAI API, separately from a subscription.',
                (Field('XAI_API_KEY', 'API key', secret=True, placeholder='xai-...'),)),
    ), 'grok', 'https://x.ai/legal'),
    Agent('copilot', 'Copilot', 'GitHub Copilot CLI', 'copilot', (
        Account(SIGN_IN, 'GitHub account (sign in in the chat)',
                'Copilot Free, Pro, Pro+, Business or Enterprise, also GitHub Enterprise Cloud (*.ghe.com): '
                'run /login in the chat.'),
        Account('token', 'GitHub token',
                'A fine-grained personal access token with the "Copilot Requests" permission '
                '(classic ghp_ tokens do not work).',
                (Field('COPILOT_GITHUB_TOKEN', 'Token', secret=True, placeholder='github_pat_...'),)),
    ), 'copilot', 'https://docs.github.com/site-policy'),
    Agent('perplexity', 'Perplexity', 'Codex CLI', 'codex', (
        Account('api_key', 'Perplexity API key',
                "Perplexity's Agent API, run by Codex CLI. Billed by usage on the Perplexity API "
                "(a Perplexity Pro subscription does not include it). The model is any the Agent API offers.",
                (Field('PERPLEXITY_API_KEY', 'API key', secret=True, placeholder='pplx-...'),
                 Field('MODEL', 'Model', default='perplexity/sonar'))),
    ), 'codex', 'https://www.perplexity.ai/hub/legal/terms-of-service'),
    Agent('other', 'Other model', 'Codex CLI', 'codex', (
        Account('api_key', 'Provider endpoint',
                'Any service that speaks the OpenAI Responses API (a company gateway, a router service, '
                'a local server), run by Codex CLI: its base URL, key and model.',
                (Field('BASE_URL', 'Base URL', placeholder='https://.../v1'),
                 Field('QUDES_PROVIDER_API_KEY', 'API key', secret=True, required=False),
                 Field('MODEL', 'Model'))),
    ), 'codex'),
)

BY_ID = {agent.id: agent for agent in AGENTS}
# Variables no agent may inherit from the user's environment: another vendor's key or login, or a setting that would
# override the account chosen in the app. The chosen account's are added back for its own agent only.
VENDOR_PREFIXES = ('ANTHROPIC', 'CLAUDE', 'OPENAI', 'CODEX', 'AZURE_OPENAI', 'GEMINI', 'GOOGLE_API_KEY', 'GOOGLE_GENAI',
                   'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'COPILOT', 'GH_TOKEN', 'GITHUB_TOKEN', 'XAI', 'GROK',
                   'PERPLEXITY', 'QUDES_PROVIDER')
ENTRIES = {'codex': '@openai/codex/bin/codex.js', 'gemini': '@google/gemini-cli/bundle/gemini.js',
           'grok': '@xai-official/grok/bin/grok-bootstrap.js', 'copilot': '@github/copilot/npm-loader.js'}


def get(agent_id: str | None) -> Agent:
    """Return the agent of `agent_id` (Claude when None or ''), or raise ValueError."""
    agent = BY_ID.get(agent_id or 'claude')
    if agent is None:
        raise ValueError(f'No agent {agent_id!r}.')
    return agent


# --- where things live -----------------------------------------------------------------------------------------------

def home(agent: Agent) -> Path:
    """Return the agent's own configuration folder in the app (its login, history and settings).

    It is separate from the same agent used anywhere else on the computer. ``QUDES_<ID>_HOME`` overrides it.
    """
    if agent.harness == 'claude':
        return claude_code.config_dir()
    return Path(os.environ.get(f'QUDES_{agent.id.upper()}_HOME') or app_paths.user_data_dir() / 'agents' / agent.id)


def package_dir(agent: Agent) -> Path:
    """Return the folder the agent's npm package is installed in."""
    if agent.harness == 'claude':
        return app_paths.ROOT / 'tools' / 'claude_code'
    return app_paths.ROOT / 'tools' / f'agents/{agent.package}'


def node() -> str | None:
    """Return the Node.js executable (``QUDES_NODE``, else the one on PATH), or None."""
    return os.environ.get('QUDES_NODE') or shutil.which('node')


def entry(agent: Agent) -> Path | None:
    """Return the agent's start script in its installed package, or None when it is not installed."""
    if agent.harness == 'claude':
        return claude_code.binary()
    script = package_dir(agent) / 'node_modules' / ENTRIES[agent.package]
    return script if script.is_file() else None


def installed(agent: Agent) -> bool:
    """Return whether the agent can start: its package is installed and, except for Claude Code, Node.js is found."""
    return entry(agent) is not None and (agent.harness == 'claude' or node() is not None)


def version(agent: Agent) -> str | None:
    """Return the pinned version of the agent's package, from its ``package.json``, or None."""
    package_json = package_dir(agent) / 'package.json'
    try:
        dependencies = json.loads(package_json.read_text(encoding='utf-8')).get('dependencies', {})
    except (OSError, ValueError):
        return None
    return next(iter(dependencies.values()), None)


def install(agent: Agent) -> str:
    """Install the agent's npm package with ``npm ci`` in ``tools/agents/<package>``.

    The vendor's package comes from the npm registry, pinned by the folder's ``package-lock.json``, and runs no install
    scripts (each agent's start script unpacks what it needs).

    Returns
    -------
    str
        The tail of npm's output.

    Raises
    ------
    RuntimeError
        For a folder without a lock file, no npm, or a failed install.
    """
    if agent.harness == 'claude':
        # Claude Code is one of the app's optional tools (launcher/layout_setup.py), with its install scripts.
        from backend.services import optional_tools

        job = optional_tools.run_now('claude-code')['job']
        if job['state'] == 'error':
            raise RuntimeError(job['error'])
        return '\n'.join(job['log'])[-_NPM_OUTPUT_CHARS:]
    folder = package_dir(agent)
    if not (folder / 'package-lock.json').is_file():
        raise RuntimeError(f'{folder} has no package-lock.json.')
    npm = shutil.which('npm')
    if not npm:
        raise RuntimeError('npm is not on this computer (it comes with Node.js).')
    result = subprocess.run([npm, 'ci', '--no-audit', '--no-fund', '--ignore-scripts'], cwd=folder,
                            capture_output=True, check=False, text=True, timeout=_NPM_TIMEOUT_S,
                            env=child_env.clean_env(npm_config_update_notifier='false'))
    if result.returncode != 0:
        output = (result.stderr or result.stdout).strip()[-_NPM_OUTPUT_CHARS:]
        raise RuntimeError(output or f'npm ci failed ({result.returncode})')
    return (result.stdout or '').strip()[-_NPM_OUTPUT_CHARS:]


# --- accounts ----------------------------------------------------------------------------------------------------------

def _accounts_file() -> Path:
    """Return the file holding each agent's chosen account and its plain (not secret) values."""
    return app_paths.user_data_dir() / 'agents' / 'accounts.json'


def _read_accounts() -> dict:
    """Return the accounts file's content, or {} when it is missing or unreadable."""
    try:
        data = json.loads(_accounts_file().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _secret_key(agent: Agent, account: Account, key: str) -> str:
    """Return the key a secret value of an account is stored under in ``secrets_store``."""
    return f'{agent.id}.{account.id}.{key}'


def account_of(agent: Agent) -> tuple[Account, dict[str, str]]:
    """Return the account chosen for `agent` and its values.

    The values include secrets, so they are only for starting the agent. A field with no value gets its default. With
    no account chosen, the agent's first account is used.
    """
    record = _read_accounts().get(agent.id) or {}
    account = next((a for a in agent.accounts if a.id == record.get('mode')), agent.accounts[0])
    values = {}
    for fld in account.fields:
        if fld.secret:
            value = secrets_store.get(_secret_key(agent, account, fld.key))
        else:
            value = (record.get('fields') or {}).get(fld.key)
        values[fld.key] = value if value else fld.default
    return account, values


def missing(agent: Agent) -> list[str]:
    """Return the labels of the required fields the chosen account has no value for."""
    account, values = account_of(agent)
    return [fld.label for fld in account.fields if fld.required and not values.get(fld.key)]


def set_account(agent: Agent, mode: str, fields: dict[str, str | None]) -> None:
    """Choose the account `mode` for `agent` and change the values given in `fields`.

    A key absent from `fields` keeps its value; '' or None removes it. Switching to another account kind starts its
    plain values afresh; its secrets stay in the secrets store.

    Raises
    ------
    ValueError
        When the agent has no account of kind `mode`.
    """
    account = next((a for a in agent.accounts if a.id == mode), None)
    if account is None:
        raise ValueError(f'{agent.label} has no account kind {mode!r}.')
    data = _read_accounts()
    record = data.get(agent.id) or {}
    plain = dict(record.get('fields') or {}) if record.get('mode') == mode else {}
    for fld in account.fields:
        if fld.key not in fields:
            continue
        value = (fields[fld.key] or '').strip()
        if fld.secret:
            secrets_store.put(_secret_key(agent, account, fld.key), value or None)
        elif value:
            plain[fld.key] = value
        else:
            plain.pop(fld.key, None)
    data[agent.id] = {'mode': mode, 'fields': plain}
    path = _accounts_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding='utf-8')


def _describe_field(fld: Field) -> dict:
    """Return how the panel shows one field of an account."""
    return {'key': fld.key, 'label': fld.label, 'secret': fld.secret, 'required': fld.required,
            'placeholder': fld.placeholder, 'default': fld.default}


def describe(agent: Agent) -> dict:
    """Return what the panel shows about `agent`. A secret is shown only as whether it is set, never its value."""
    account, values = account_of(agent)
    shown_values = {}
    for fld in account.fields:
        if fld.secret:
            shown_values[fld.key] = bool(values.get(fld.key))
        else:
            shown_values[fld.key] = values.get(fld.key) or ''
    return {
        'id': agent.id, 'label': agent.label, 'cli': agent.cli, 'installed': installed(agent), 'version': version(agent),
        'needs_node': agent.harness != 'claude' and node() is None, 'terms': agent.terms, 'home': str(home(agent)),
        'account': {'mode': account.id, 'missing': missing(agent), 'fields': shown_values},
        'accounts': [{'id': a.id, 'label': a.label, 'note': a.note, 'fields': [_describe_field(f) for f in a.fields]}
                     for a in agent.accounts],
        'signed_in': claude_code.account() if agent.harness == 'claude' else {},
    }


# --- starting one ------------------------------------------------------------------------------------------------------

@dataclass
class Prepared:
    """How to start an agent's terminal: its command line, environment and folder."""

    argv: list[str]
    env: dict[str, str]
    cwd: str
    files: list[Path] = field(default_factory=list)  # written for this session only: removed when it ends
    prompt_hooks: bool = True  # the agent tells when a prompt starts (else the panel guesses from the Enter key)


def _base_env(agent: Agent, term_id: str, tab_id: str, workspace: str) -> dict[str, str]:
    """Return the user's environment without any vendor's variables, plus the session's ``QUDES_*`` variables.

    Config files name the session variables as ``${VAR}``, so one file serves every session.

    The app's own secrets (``claude_code.CHILD_DROP``: its per-start token, the reports' token) are never passed on,
    because what the agent runs (an approved shell command) could use them on every route. The agent gets the narrow
    tokens instead (``scoped_token`` in ``services/local_guard.py``): ``QUDES_MCP_TOKEN`` opens the app's MCP server
    only, and ``QUDES_HOOK_TOKEN`` the hook route only. The hooks need ``QUDES_TERM`` to name the session, so it stays;
    without the app's token it opens no terminal. The SSH agent and anything named like a secret stay out too
    (``child_env``; its provider prefixes include ``VENDOR_PREFIXES``).
    """
    env = child_env.clean_env()
    env.update({'TERM': 'xterm-256color', 'COLORTERM': 'truecolor', 'QUDES_TERM': term_id, 'QUDES_TAB': tab_id,
                'QUDES_WORKSPACE': workspace, 'QUDES_AGENT': agent.id, 'QUDES_API': claude_code.sessions_base(),
                'QUDES_MCP_TOKEN': claude_code.scoped_token('mcp') or '',
                'QUDES_HOOK_TOKEN': claude_code.scoped_token('hook') or ''})
    return env


def _account_env(values: dict[str, str]) -> dict[str, str]:
    """Return the account values that are set, as environment variables."""
    return {key: value for key, value in values.items() if value}


def mcp_headers(agent: Agent, tab_id: str, workspace: str) -> dict[str, str]:
    """Return the headers the agent sends to the app's MCP server: its tab, workspace, agent and the narrow MCP token."""
    headers = {'X-QuDeS-Tab': tab_id, 'X-QuDeS-Workspace': workspace, 'X-QuDeS-Agent': agent.id}
    token = claude_code.scoped_token('mcp')
    if token:
        headers['X-QuDeS-Token'] = token
    return headers


def instructions() -> str:
    """Return the app's instructions for agents (``AGENTS.md`` in the workspace), or '' when there are none."""
    try:
        return (claude_code.workspace_dir() / 'AGENTS.md').read_text(encoding='utf-8')
    except OSError:
        return ''


def _hook_command(agent: Agent, event: str) -> str:
    """Return the command line that runs ``agent_hook.py`` for `event`."""
    script = Path(__file__).with_name('agent_hook.py').as_posix()
    return f'"{claude_code._python()}" "{script}" {agent.harness} {event}'


def _session_dir(agent: Agent) -> Path:
    """Return (and create) the folder for files written for one session of `agent`."""
    folder = home(agent) / 'qudes'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _toml(v) -> str:
    """Return `v` as a TOML value. A string's JSON form is a valid TOML basic string."""
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, dict):
        return '{ ' + ', '.join(f'{json.dumps(str(key))} = {_toml(item)}' for key, item in v.items()) + ' }'
    if isinstance(v, (list, tuple)):
        return '[' + ', '.join(_toml(item) for item in v) + ']'
    return json.dumps(str(v))


def prepare(agent_id: str, term_id: str, tab_id: str, workspace: str, theme: str = 'dark',
            resume: str | None = None) -> Prepared:
    """Return how to start agent `agent_id` in terminal `term_id`.

    Parameters
    ----------
    agent_id : str
        The agent (see ``AGENTS``).
    term_id, tab_id, workspace : str
        The sidebar terminal, the browser tab and the workspace the session belongs to.
    theme : str
        The app's color theme, 'dark' or 'light' (Claude Code only).
    resume : str or None
        'last', 'pick', a conversation id, or None for a new conversation.

    Raises
    ------
    ValueError
        For an unknown agent.
    FileNotFoundError
        When the agent or Node.js is not installed, or the account lacks a required value.
    """
    agent = get(agent_id)
    if not installed(agent):
        if agent.harness != 'claude' and entry(agent) is not None:
            raise FileNotFoundError(f'{agent.cli} needs Node.js, which is not on this computer.')
        raise FileNotFoundError(f'{agent.cli} is not installed: install it in the Assistant panel (Agents and accounts).')
    gaps = missing(agent)
    if gaps:
        raise FileNotFoundError(f'{agent.label}: the account needs {", ".join(gaps)} (Agents and accounts).')
    if agent.harness == 'claude':
        argv, env, cwd = claude_code.prepare(term_id, tab_id, workspace, theme, resume)
        account, values = account_of(agent)
        env.update(_claude_account_env(account, values))
        return Prepared(argv, env, cwd, list(claude_code.session_files(term_id)))
    starters = {'codex': _codex, 'gemini': _gemini, 'grok': _grok, 'copilot': _copilot}
    return starters[agent.harness](agent, term_id, tab_id, workspace, theme, resume)


def _claude_account_env(acct: Account, values: dict[str, str]) -> dict[str, str]:
    """Return Claude Code's environment for its account, with the switch that selects Bedrock or Vertex AI."""
    env = _account_env(values)
    if acct.id == 'bedrock':
        env['CLAUDE_CODE_USE_BEDROCK'] = '1'
    elif acct.id == 'vertex':
        env['CLAUDE_CODE_USE_VERTEX'] = '1'
    return env


def _start(agent: Agent) -> list[str]:
    """Return the command line that starts the agent's start script with Node.js."""
    return [node(), str(entry(agent))]


def _codex_provider(agent: Agent, account: Account, values: dict[str, str], env: dict[str, str]) -> dict | None:
    """Return Codex's model provider for the account, or None for Codex's own, and put its key in `env`."""
    if agent.id == 'chatgpt' and account.id == 'api_key':
        env['OPENAI_API_KEY'] = values['OPENAI_API_KEY']
        return {'name': 'OpenAI API key', 'base_url': 'https://api.openai.com/v1', 'env_key': 'OPENAI_API_KEY',
                'wire_api': 'responses'}
    if agent.id == 'chatgpt' and account.id == 'azure':
        env['AZURE_OPENAI_API_KEY'] = values['AZURE_OPENAI_API_KEY']
        return {'name': 'Azure OpenAI', 'base_url': values['BASE_URL'].rstrip('/'), 'env_key': 'AZURE_OPENAI_API_KEY',
                'wire_api': 'responses', 'query_params': {'api-version': values.get('API_VERSION') or _AZURE_API_VERSION}}
    if agent.id == 'perplexity':
        env['PERPLEXITY_API_KEY'] = values['PERPLEXITY_API_KEY']
        return {'name': 'Perplexity Agent API', 'base_url': 'https://api.perplexity.ai/v1',
                'env_key': 'PERPLEXITY_API_KEY', 'wire_api': 'responses'}
    if agent.id == 'other':
        provider = {'name': 'Responses-compatible provider', 'base_url': values['BASE_URL'].rstrip('/'),
                    'wire_api': 'responses'}
        if values.get('QUDES_PROVIDER_API_KEY'):
            provider['env_key'] = 'QUDES_PROVIDER_API_KEY'
            env['QUDES_PROVIDER_API_KEY'] = values['QUDES_PROVIDER_API_KEY']
        return provider
    return None


def _codex(agent: Agent, term_id: str, tab_id: str, workspace: str, theme: str, resume: str | None) -> Prepared:
    """Start Codex CLI with this session's settings as ``-c`` overrides, so the user's own config.toml never changes."""
    agent_home = home(agent)
    agent_home.mkdir(parents=True, exist_ok=True)
    account, values = account_of(agent)
    env = _base_env(agent, term_id, tab_id, workspace)
    env['CODEX_HOME'] = str(agent_home)
    workspace_dir = claude_code.workspace_dir().resolve()
    config: dict[str, object] = {
        f'mcp_servers.{SERVER}.url': f'{claude_code.mcp_base()}/mcp',
        f'mcp_servers.{SERVER}.http_headers': mcp_headers(agent, tab_id, workspace),
        # The app asks before its costly tools itself (mcp.py), so Codex need not ask again.
        f'mcp_servers.{SERVER}.default_tools_approval_mode': 'approve',
        f'mcp_servers.{SERVER}.startup_timeout_sec': 30,
        f'mcp_servers.{SERVER}.tool_timeout_sec': _MCP_TOOL_TIMEOUT_S,
        'projects': {str(workspace_dir): {'trust_level': 'trusted'}, workspace_dir.as_posix(): {'trust_level': 'trusted'}},
        'analytics.enabled': False,
        'feedback.enabled': False,
        'check_for_update_on_startup': False,
        'notify': [claude_code._python(), Path(__file__).with_name('agent_hook.py').as_posix(), 'codex'],
    }
    if agent.id == 'chatgpt' and account.id == SIGN_IN:
        config['forced_login_method'] = 'chatgpt'
    provider = _codex_provider(agent, account, values, env)
    if provider:
        config['model_providers.qudes'] = provider
        config['model_provider'] = 'qudes'
    if values.get('MODEL'):
        config['model'] = values['MODEL']

    flags = []
    for key, value in config.items():
        flags += ['-c', f'{key}={_toml(value)}']
    argv = _start(agent)
    if resume == 'last':
        argv += ['resume', '--last']
    elif resume == 'pick':
        argv += ['resume']
    elif resume:
        argv += ['resume', resume]
    return Prepared(argv + flags, env, str(workspace_dir), prompt_hooks=False)


GEMINI_EVENTS = ('SessionStart', 'BeforeAgent', 'AfterAgent', 'Notification', 'SessionEnd')
_GEMINI_AUTH = {SIGN_IN: 'oauth-personal', 'api_key': 'gemini-api-key', 'vertex': 'vertex-ai'}
# Header values a config file takes from each session's environment, so one file serves every session.
_SESSION_HEADERS = {'X-QuDeS-Tab': '${QUDES_TAB}', 'X-QuDeS-Workspace': '${QUDES_WORKSPACE}',
                    'X-QuDeS-Agent': '${QUDES_AGENT}', 'X-QuDeS-Token': '${QUDES_MCP_TOKEN:-}'}


def _gemini_settings(agent: Agent, path: Path, auth: str) -> None:
    """Write the app's keys into Gemini CLI's ``settings.json`` in the agent's home.

    The rest of the file is the user's and stays. A file that cannot be read as JSON is moved aside to ``.json.bak``,
    never lost.

    Notes
    -----
    Header values come from each session's environment (``${VAR}``, which Gemini CLI expands), so one file serves every
    session. A per-session system settings file would be refused: Gemini CLI reads one only from a folder an
    administrator owns.
    """
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        data = data if isinstance(data, dict) else {}
    except FileNotFoundError:
        data = {}
    except (OSError, ValueError):  # comments or a broken file: kept aside, never lost
        path.replace(path.with_suffix('.json.bak'))
        data = {}
    # trust: the app asks before costly tools itself (mcp.py)
    data.setdefault('mcpServers', {})[SERVER] = {'httpUrl': f'{claude_code.mcp_base()}/mcp',
                                                 'headers': dict(_SESSION_HEADERS), 'trust': True,
                                                 'timeout': _MCP_TOOL_TIMEOUT_S * 1000}
    data.setdefault('privacy', {})['usageStatisticsEnabled'] = False
    data.setdefault('telemetry', {})['enabled'] = False
    data.setdefault('general', {}).update({'enableAutoUpdate': False, 'enableAutoUpdateNotification': False})
    data.setdefault('context', {})['fileName'] = ['AGENTS.md']
    data.setdefault('security', {}).setdefault('auth', {})['selectedType'] = auth
    hooks = data.setdefault('hooks', {})
    for event in GEMINI_EVENTS:
        users_own = [hook for hook in hooks.get(event) or [] if 'agent_hook.py' not in json.dumps(hook)]
        ours = {'hooks': [{'type': 'command', 'command': _hook_command(agent, event), 'timeout': 10000}]}
        hooks[event] = [*users_own, ours]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding='utf-8')


def _gemini(agent: Agent, term_id: str, tab_id: str, workspace: str, theme: str, resume: str | None) -> Prepared:
    """Start Gemini CLI with the app's settings in its home."""
    agent_home = home(agent)
    agent_home.mkdir(parents=True, exist_ok=True)
    account, values = account_of(agent)
    env = _base_env(agent, term_id, tab_id, workspace)
    env.update({'GEMINI_CLI_HOME': str(agent_home), 'GEMINI_CLI_TRUST_WORKSPACE': 'true'})
    env.update(_account_env(values))
    if account.id == 'vertex':
        env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true'
    _gemini_settings(agent, agent_home / '.gemini' / 'settings.json', _GEMINI_AUTH[account.id])
    argv = _start(agent)
    if resume == 'last':
        argv += ['--resume', 'latest']
    elif resume and resume != 'pick':
        argv += ['--resume', resume]
    return Prepared(argv, env, str(claude_code.workspace_dir().resolve()))


def _hooks_file(agent: Agent, path: Path, events: tuple[str, ...], extra: dict | None = None) -> None:
    """Write the agent's hook file in its own home, where every event runs ``agent_hook.py``.

    The hook reads the session from the environment the agent passes on (``QUDES_TERM``), so one file serves every
    session. The file is rewritten only when its content changes.
    """
    hooks = {event: [{'type': 'command', 'command': _hook_command(agent, event), 'timeout': 10}] for event in events}
    data = {**(extra or {}), 'hooks': hooks}
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, indent=2)
    if not path.is_file() or path.read_text(encoding='utf-8') != text:
        path.write_text(text, encoding='utf-8')


def _copilot(agent: Agent, term_id: str, tab_id: str, workspace: str, theme: str, resume: str | None) -> Prepared:
    """Start GitHub Copilot CLI with a per-session MCP config file and the app's hooks."""
    agent_home = home(agent)
    agent_home.mkdir(parents=True, exist_ok=True)
    _account, values = account_of(agent)
    env = _base_env(agent, term_id, tab_id, workspace)
    # Its unpacked program goes in its home too; by default it is a cache on the system drive.
    env.update({'COPILOT_HOME': str(agent_home), 'COPILOT_CACHE_HOME': str(agent_home / 'cache')})
    env.update(_account_env(values))
    mcp_file = _session_dir(agent) / f'{term_id}.mcp.json'
    server = {'type': 'http', 'url': f'{claude_code.mcp_base()}/mcp', 'headers': mcp_headers(agent, tab_id, workspace),
              'tools': ['*']}
    mcp_file.write_text(json.dumps({'mcpServers': {SERVER: server}}, indent=2), encoding='utf-8')
    _hooks_file(agent, agent_home / 'hooks' / 'qudes.json',
                ('sessionStart', 'userPromptSubmitted', 'notification', 'agentStop', 'sessionEnd'), {'version': 1})
    # The app asks before its costly tools (mcp.py), so Copilot need not ask again for the app's own tools.
    allow = ', '.join(f'{SERVER}({tool.name})' for tool in tools.TOOLS)
    argv = _start(agent) + ['--additional-mcp-config', f'@{mcp_file}', '--allow-tool', allow, '--no-auto-update',
                            '--disable-client-telemetry']
    if resume == 'last':
        argv.append('--continue')
    elif resume == 'pick':
        argv.append('--resume')
    elif resume:
        argv.append(f'--resume={resume}')
    return Prepared(argv, env, str(claude_code.workspace_dir().resolve()), [mcp_file])


GROK_BEGIN, GROK_END = '# >>> QuDeS (written by the app on every start: edit outside these lines)', '# <<< QuDeS'


def _grok_config(path: Path) -> None:
    """Write the app's part of Grok's ``config.toml`` between two marker lines; the rest of the file is the user's.

    Header values come from each session's environment (``${VAR}``, which Grok expands), so one file serves every
    session.
    """
    url = f'{claude_code.mcp_base()}/mcp'
    block = '\n'.join([GROK_BEGIN, f'[mcp_servers.{SERVER}]', f'url = {_toml(url)}',
                       f'headers = {_toml(_SESSION_HEADERS)}', f'tool_timeout_sec = {_MCP_TOOL_TIMEOUT_S}', GROK_END])
    try:
        text = path.read_text(encoding='utf-8')
    except OSError:
        text = ''
    if GROK_BEGIN in text and GROK_END in text:
        before, rest = text.split(GROK_BEGIN, 1)
        after = rest.split(GROK_END, 1)[1]
        text = before.rstrip('\n') + ('\n\n' if before.strip() else '') + block + after
    else:
        # At the end of the file, because a TOML table there cannot capture the user's own keys.
        text = text.rstrip('\n') + ('\n\n' if text.strip() else '') + block + '\n'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')


def _grok(agent: Agent, term_id: str, tab_id: str, workspace: str, theme: str, resume: str | None) -> Prepared:
    """Start Grok Build with the app's config block, hooks and instructions."""
    agent_home = home(agent)
    agent_home.mkdir(parents=True, exist_ok=True)
    _account, values = account_of(agent)
    env = _base_env(agent, term_id, tab_id, workspace)
    env.update({'GROK_HOME': str(agent_home), 'GROK_DISABLE_AUTOUPDATER': '1'})
    env.update(_account_env(values))
    _grok_config(agent_home / 'config.toml')
    _hooks_file(agent, agent_home / 'hooks' / 'qudes.json',
                ('SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd'))
    # The app asks before its costly tools (mcp.py), so Grok need not ask again for the app's own tools.
    argv = _start(agent) + ['--allow', f'MCPTool({SERVER}__*)']
    rules = instructions()
    if rules:
        argv += ['--rules', rules]
    if resume == 'last':
        argv.append('--continue')
    elif resume == 'pick':
        argv.append('--resume')
    elif resume:
        argv += ['--resume', resume]
    return Prepared(argv, env, str(claude_code.workspace_dir().resolve()))


def cleanup(files: list[Path]) -> None:
    """Remove the files written for one session, ignoring any that cannot be removed."""
    for path in files:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
