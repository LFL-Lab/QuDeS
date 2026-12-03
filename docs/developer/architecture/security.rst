Security model
==============

QuDeS is a desktop app for one person. It runs design scripts, solvers and shells with that person's own permissions,
so its protections are about who can ask it to do so, and about which secrets the programs it starts can see. This
page lists what is protected, what is not, and where each rule lives in the code.

Who can use the servers
-----------------------

The servers listen on 127.0.0.1 unless ``QUDES_LAN=1`` opens them to the network. ``services/local_guard.py`` refuses
a request that does not come from a loopback address, that names a host other than this computer, or that comes from
a page of another origin. When the launcher starts the app it also sets ``QUDES_TOKEN``, a secret made at each start,
and every request must carry it. The browser gets in through a one-time code that the launcher signs with that
secret, and keeps a cookie that holds a key derived from it, never the secret itself (see :doc:`../overview`, "The
per-launch token"). Another account on the computer, a page served from another local port, or a web site therefore
cannot use the servers.

Without ``QUDES_TOKEN``, as in the tests or when a developer starts ``uv run python backend/run.py`` by hand, no
token is asked for, and the servers print a warning when they start. Use that mode only on a computer no one else uses.

In a GitHub Codespace the browser reaches the servers through the Codespace's port forwarding, and the ports are
private to the Codespace's owner. Keep them private (``docs/codespaces.md``): a public port would let anyone who has
the address use the app.

The assistant
-------------

The sidebar's agents are command-line programs started by the app. Each runs with the user's permissions and can use
its own shell and file tools under its own permission settings (Claude Code's settings come from ``claude_code.py``,
which also denies it the folders kept from the assistant). They reach the app only through its MCP server
(``/mcp``), with a narrow token that opens nothing else.

``services/assistant/mcp.py`` asks the user in the app before every tool that starts, stops, submits, exports, sends
or loads something, whoever calls it. The agent's name in the request only labels the question, because the caller
sets it. The question shows the tool's line and its exact arguments; arguments too long to show are refused, and an
unanswered question is a no after five minutes. Claude Code's settings allow these tools, so it does not ask a second
time.

``app_api_call`` reaches the rest of the app's REST API. It never reaches the DRC routes, the assistant's own routes,
the cluster login and terminal, cluster commands and file transfers, bug reports, a custom component's code, or the
routes that load or import a design script; for every method but GET it never reaches the rest of ``/api/hpc``, the
local Palace run or the Palace submit either. Those have their own tools, whose approval says what they do, or are
for the user alone. The servers refuse the most sensitive of these again for any request the assistant's tools send
(``ASSISTANT_REFUSED`` in ``local_guard.py``). No tool reads, sends or writes a path in the folders kept from the
assistant (the DRC decks and the assistant's own login).

What the programs the app starts can see
----------------------------------------

Design scripts, custom components, the layout engines, the Julia workers, the AEDT job runner, the mesher, local
Palace, the SQuADDS worker and the agents get the user's environment without its secrets
(``services/child_env.py``). That removes the app's own keys, the SSH agent socket, AI providers' keys and logins, and
any variable whose name says it holds a token, a secret, a password, an API or access key, or credentials. An agent
gets back only its own session's variables and the account the user chose for it. The HPC login keeps the SSH agent,
because it runs in the app's own process.

Saved credentials
-----------------

The app saves two kinds of credentials: the API keys and tokens typed into the assistant panel for an agent's
account, and the GitHub token for bug reports. Both are in ``user_data/agents/secrets.json``
(``services/assistant/secrets_store.py``). On Windows each value is encrypted with DPAPI for the signed-in Windows
user, so a copy of the file is of no use on another account or computer. On Linux and macOS the file is created
readable by its owner only. The panel is told only whether a value is set. An agent's values go only to that agent's
process; the reports' token goes only to GitHub.

To remove them, clear the field in the assistant panel, run ``python -m backend.services.reports forget-token``, or
delete the file. The HPC login does not save the password or anything typed in answer to a prompt.

Bug reports
-----------

``services/reports.py`` keeps every report in ``user_data/settings/reports/<id>/``: ``report.json`` (the fields, the
original paths and the sending state), ``report.md`` (the text) and ``files/`` (copies of the attached files and
folders). The copy never follows a symbolic link or junction out of a chosen folder, and a picked link is refused.
``services/redact.py`` replaces credentials in the description and in the copied text files with ``[REDACTED]``:
well-known token shapes, ``Authorization`` header values, private key blocks, values of settings whose names say they
are secret, and the exact values of the credentials above and of secret-named environment variables. It is a safety
net, not a guarantee, so the review shows what is left.

Nothing is sent until the user presses **Send to GitHub** in the report's review. The review shows the Issue's exact
title and text, the repository, whether it is private, and the files of the upload (the first 2000 by name, and how
many more). Sending binds a fingerprint of all of that, every file included. If any of it changes before the report goes out (the settings, the repository's privacy, a copied file),
nothing is sent and the report goes back to review. The files and the full ``report.md`` are uploaded only to a
private repository: the Issues' repository, or ``reports.attachments_repo`` in site.json. Otherwise the Issue holds
the text alone and says the files stayed on the reporter's computer. ``report.json`` is never uploaded.

**Delete report** in the review removes the report's folder. An Issue or upload already on GitHub stays there; a
maintainer of that repository removes it.

What is not protected
---------------------

A design script, a custom component's code or a script imported into the Design tab is Python that runs as the user,
with the user's access to files and the network. QuDeS does not sandbox it. Open only scripts you trust, as you would
before running them with Python yourself. Among the app's tools, the assistant can load a script only with
``load_design_in_simulate``, whose approval says that the script will run.

Removing secrets from a child's environment keeps them from being read there; it does not stop a program from reading
files that the user can read. The same holds for an agent's own shell commands, which its own permission settings
govern.
