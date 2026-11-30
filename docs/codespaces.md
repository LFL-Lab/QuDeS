# Running QuDeS in GitHub Codespaces

A Codespace is a computer in GitHub's cloud with this repository's app installed and started. You use it from your
browser, so there is nothing to install on your own machine. It is the quickest way to run real simulations without
installing QuDeS.

## Open it

Choose **Code > Codespaces > Create codespace on main** on the repository page, or use the badge in the README. The
first start takes several minutes: it builds the container, installs the Python environment and the web app, and sets
up the design tools (about 2 GB, including Julia). When it has finished, the forwarded port 5174 opens QuDeS in a new
browser tab. If it does not open, find port 5174 in the Ports tab and open its address. The servers write their output
to `.devcontainer/logs/` in the Codespace.

The ports are private: only your GitHub account can open them. Keep it that way. QuDeS can run design scripts and open
shells, so do not make a port public.

## What works

Everything that does not need Ansys: the Schematic, Design, GDS 4 Fab and Simulate pages up to the mesh and the Palace
bundle, the Modules, the Simulation Tracker, the tutorials and the Knowledge pages. Ansys AEDT (HFSS,
Q3D, Maxwell) is commercial software and is not in the container, so its buttons stay unavailable.

Palace is optional. It is not installed in the container. Install it as described in
[install-linux-macos.md](install-linux-macos.md#palace-on-your-own-computer) if you want to solve in the Codespace, or
prepare the bundle there and run it on a cluster.

Files you save stay inside the Codespace. Download what you want to keep before you delete it.

## What it costs

A Codespace uses your own GitHub Codespaces quota. Free and paid accounts get a monthly amount of core hours and
storage, and a Codespace that is running or stopped uses it. The container asks for 4 cores, 16 GB of memory and 64 GB
of storage, and large meshes need more than that: change the machine type from the Codespaces menu if needed. Look up
the current allowance on GitHub's pricing page for Codespaces.

## Stop it

- Stop the app only: run `bash .devcontainer/stop.sh` in the Codespace terminal. `bash .devcontainer/start.sh` starts
  it again.
- Stop the Codespace: use **Codespaces: Stop Current Codespace** from the command palette, or the Stop button at
  https://github.com/codespaces. A stopped Codespace costs only storage. GitHub also stops an idle Codespace by itself
  after a time that you can set.
- Delete the Codespace at https://github.com/codespaces when you no longer need its files.

## How the app's local-only guard works here

QuDeS serves only this computer (`backend/services/local_guard.py`). In a Codespace your browser reaches the servers
through GitHub's port forwarding, under the name `<codespace name>-<port>.app.github.dev`. The container sets
`QUDES_CODESPACES=1`, and then the guard also accepts that one Codespace's own forwarded names. Names of other
Codespaces and of any other site stay refused, and the connection to a server must still come from the container's own
loopback address. It is not the `QUDES_LAN` network opening, and it does nothing outside a Codespace.
