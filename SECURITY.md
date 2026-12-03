# Security policy

## Reporting a vulnerability

Please do not open a public Issue for a security problem. Report it privately through GitHub instead: open the
repository's **Security** tab and choose **Report a vulnerability**. Only the maintainers see the report, and we
reply there.

Say which version or commit you used, how to reproduce the problem, and what an attacker could do with it. Leave out
real credentials, private designs and other people's data; a minimal example is enough.

## Supported versions

Security fixes are made on `main` and ship in the next release. Use the latest release.

## Scope

QuDeS is a desktop app for one person, and its servers listen on this computer only. What it protects, and what it
does not, is described in `docs/developer/architecture/security.rst`. Design scripts and custom components are Python
that runs with your own permissions, so a script that does harm when you run it is not a vulnerability in QuDeS.
