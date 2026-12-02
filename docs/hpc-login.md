# Logging in to a cluster from the HPC page

The HPC page logs in to a Slurm cluster over SSH, the same way `ssh` does, and keeps that one login for the terminal,
the file transfers and the job commands. This page explains how the app makes sure it is talking to your cluster, what
it does with your password, and what to do when your site uses a jump host or two-factor login.

## Checking the cluster's host key

Every SSH server proves who it is with a host key. The app checks that key before it sends your password, and it
reads the keys you already trust from two places: OpenSSH's own `~/.ssh/known_hosts` (hashed entries included) and the
app's file `user_data/state/ansys_sim_hpc_known_hosts`. A cluster on a port other than 22 is listed as
`[host]:port`, as OpenSSH writes it, so each port has its own keys.

When the key matches a stored one, the login goes on without a question. When the cluster is known but offers a
different key, or a key of a type that was never stored for it, the app refuses to connect and says so. Ask your HPC
admins whether the key really changed. If it did, remove the old line from the known_hosts file and connect again.

The first time you connect, the page shows the key's SHA256 fingerprint and asks whether to continue. Answer yes only
if it matches the fingerprint your HPC admins publish for that host (most sites list them on their documentation
pages). If you can already log in with `ssh` from a computer you trust, `ssh-keygen -lf ~/.ssh/known_hosts` there shows
the fingerprints it has stored. Once you answer yes, the key is stored and you are not asked again.

### Fingerprints from the site configuration

An admin who sets up `site.json` for a group can list the published fingerprints of each cluster under `host_keys`:

```json
"hpc": {
  "host": "login.hpc.example.edu",
  "port": 22,
  "host_keys": ["SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdE"]
}
```

A cluster in the `clusters` list takes its own `host_keys` the same way. The app then checks the key against that list
instead of asking: a key on the list is accepted and stored, and any other key is refused. The fingerprints count only
for the host and port they are written under. Only `SHA256:` fingerprints are read; an MD5 fingerprint is ignored.

## Your password and keys

The password you type on the page answers the cluster's password question for that one login and nothing else. It is
not saved in the page settings, in the browser or on disk, it does not appear in the status, in error messages or in
the log, and the backend drops it as soon as the login succeeds, fails or is canceled. (Python cannot overwrite the
memory a string used, so the bytes stay in the backend's memory until that memory is reused.)

A passphrase for an encrypted key file is asked for on the page when the key is opened and is used only to open it.

When you leave the key file empty, the app first tries the keys of your SSH agent, if one is running (`ssh-agent`, or
the OpenSSH Authentication Agent service on Windows). The agent signs the login itself, so neither the key nor its
passphrase passes through the app. At most three agent keys are tried before the password, so that a full agent does
not use up the cluster's login attempts. Set the environment variable `QUDES_HPC_NO_AGENT=1` to switch this off.

## Jump hosts and two-factor login

The app logs in with a password or a key. A server that asks for anything else during the login, such as a one-time
code or a Duo choice, makes the login fail with a message that says so. The app also does not follow `ProxyJump`
settings from `~/.ssh/config`.

Both cases work through an SSH tunnel that you open yourself with the `ssh` command. It does the jump and any
two-factor questions in your own terminal, and the app then connects through it. For a cluster `login.hpc.example.edu`
behind a gateway `gateway.example.edu`, run:

```bash
ssh -N -L 2222:login.hpc.example.edu:22 you@gateway.example.edu
```

Leave it running, and on the HPC page connect to host `localhost`, port `2222`, with your cluster user name. The
host key you see is the cluster's own (it is stored as `[localhost]:2222`), so compare it with the cluster's published
fingerprint as usual. If your site needs two-factor login on the cluster itself, ask the admins whether key logins are
allowed; a key in your SSH agent then logs in without the second factor where the site permits it.

## One login per host

Each host name has one login at a time. To use the same host on another port, disconnect first. Jobs remember the
port they were submitted over, and the app refuses to show the log, cancel or download a job over a login to another
port of the same host name, because that can be a different machine.

## Downloads

Results are copied into the folder you chose, and nothing is written outside it. Only regular files and folders come
across: links on the cluster, pipes and devices are left out. Names that Windows cannot keep as a plain file name
(such as `NUL`, `a?b` or a name ending in a dot) are left out too. If two names differ only in upper and lower case,
which Windows and macOS treat as the same file, the download stops rather than let one replace the other. Each file
arrives as `<name>.part` and takes its real name only when it is complete, so a stopped or failed download never
leaves a cut file behind. At most two job downloads run at once; the others wait their turn and can be stopped while
they wait.
