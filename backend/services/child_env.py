"""The environment of the programs the app starts that run code it did not write itself.

Design scripts, custom components, the layout engines, the solvers, the meshers, the Julia workers and the assistant's
agents all run with the user's own permissions. They get the user's environment, so that licenses, PATH, module and
Julia settings work, but not the secrets in it that they do not need:

- the app's own keys (``QUDES_TOKEN`` opens every route of the running app; the narrow assistant tokens; the reports'
  GitHub token; the assistant session's id),
- the SSH agent (``SSH_AUTH_SOCK``), which would let them log in to any host the user's keys open (the HPC login runs
  in the app's own HPC server, which keeps it),
- AI providers' keys and logins, and
- any variable whose name says it holds a token, a secret, a password, an API or access key, or credentials.

A worker that needs one of them gets it back explicitly (``keep``), as the assistant's agents get the account the user
chose for them.
"""
from __future__ import annotations

import os
import re
from collections.abc import Iterable, Mapping

# The app's own secrets.
APP_SECRETS = frozenset({'QUDES_TOKEN', 'QUDES_TERM', 'QUDES_REPORT_TOKEN', 'QUDES_HOOK_TOKEN', 'QUDES_MCP_TOKEN'})
# Access to the user's SSH keys.
SSH_AGENT = frozenset({'SSH_AUTH_SOCK', 'SSH_AGENT_PID'})
# AI providers' keys, logins and account settings (also the assistant's own: see assistant/agents.py).
PROVIDER_PREFIXES = ('ANTHROPIC', 'CLAUDE', 'OPENAI', 'CODEX', 'AZURE_OPENAI', 'GEMINI', 'GOOGLE_API_KEY',
                     'GOOGLE_GENAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'COPILOT', 'GH_TOKEN',
                     'GITHUB_TOKEN', 'XAI', 'GROK', 'PERPLEXITY', 'QUDES_PROVIDER', 'HF_TOKEN',
                     'HUGGING_FACE_HUB_TOKEN')
# A name that says what it holds, as a whole part of the name: AWS_SECRET_ACCESS_KEY, NPM_TOKEN, DB_PASSWORD,
# MY_API_KEY, GOOGLE_APPLICATION_CREDENTIALS - but not TOKENIZERS_PARALLELISM.
_SECRET_NAME = re.compile(r'(^|_)(TOKENS?|SECRETS?|PASSWORDS?|PASSWD|API_?KEYS?|ACCESS_?KEYS?|PRIVATE_?KEYS?|'
                          r'CREDENTIALS?)($|_)', re.I)


def is_secret(name: str) -> bool:
    """Whether a variable is one a child must not inherit (see the module's notes)."""
    upper = name.upper()
    return (upper in APP_SECRETS or upper in SSH_AGENT or upper.startswith(PROVIDER_PREFIXES)
            or bool(_SECRET_NAME.search(upper)))


def clean_env(base: Mapping[str, str] | None = None, keep: Iterable[str] = (), **extra: str) -> dict[str, str]:
    """`base` (this process's environment by default) without its secrets, plus `extra`.

    `keep` names variables that stay even though they look secret, for a child that needs them.
    """
    kept = {name.upper() for name in keep}
    env = {key: value for key, value in (os.environ if base is None else base).items()
           if key.upper() in kept or not is_secret(key)}
    env.update(extra)
    return env
