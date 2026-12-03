"""The app's tools for the sidebar's agents, in one registry served over MCP (``mcp.py``).

The tools serve the sidebar's agents and any other MCP client connected to the app. Each :class:`Tool` has an input
model, says where it runs, whether it needs the user's approval, and what it changes.

- ``side='server'`` tools run here: ``simulate.py``, ``results.py``, the documents and the component library.
- ``side='client'`` tools run in an open QuDeS browser tab, where their state lives: the page, the Design tab's
  document, the Simulate settings and the HPC logins. The HPC logins may sit in their own process (``hpc_server.py``),
  reached through the browser's proxy. ``bridge.py`` relays the call to the tab and its result back. Each takes an
  extra ``app_tab`` argument to run in another open tab (``mcp.py``).
- ``approval`` is a function of the input that gives one line about what the call will do. The app asks the user in
  the tab before each such call, whoever calls it, and shows the call's exact arguments (``mcp.py``). Claude Code's
  settings therefore allow these tools, so it does not ask a second time (``claude_code.py``).
- ``changes`` lists the topics ('design', 'sim-job') an open page refreshes after the tool succeeded.

The descriptions and field descriptions here are read by the model, so they are written for it.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Callable, Literal

from pydantic import BaseModel, Field, ValidationError

from backend.services.assistant import knowledge, results, simulate

PAGES = ('/', '/schematic', '/design', '/design/builder', '/gds4fab', '/simulate', '/simulate/mesh', '/modules', '/modules/lom',
         '/modules/epr', '/modules/blackbox', '/modules/transmon', '/modules/coherence', '/modules/surface-loss',
         '/modules/meander', '/modules/qcap', '/modules/capacitance-db', '/results', '/tracker', '/hpc', '/tutorials',
         '/knowledge')


# Input models. Each tool's input is validated before it runs, because the API does not check streamed tool inputs.

# The input models carry no docstrings, because pydantic would put them into the schema the model reads.
class _In(BaseModel):
    model_config = {'extra': 'forbid'}  # unknown arguments are refused


class NoIn(_In):
    pass


class SearchIn(_In):
    query: str = Field(min_length=1)


class ReadDocIn(_In):
    doc: str
    section: str | None = None


class ToolIn(_In):
    tool: Literal['gdsfactory', 'gdswell', 'metal', 'devicelayout']


class ComponentIn(ToolIn):
    name: str


class NavigateIn(_In):
    page: Literal[PAGES]  # type: ignore[valid-type]


class TutorialIn(_In):
    id: str
    mode: Literal['guide', 'read'] = 'read'


class EditOp(BaseModel):
    model_config = {'extra': 'allow'}
    op: Literal['new_design', 'set_name', 'add_component', 'set_params', 'move', 'remove', 'rename', 'connect',
                'disconnect', 'set_connection_params', 'place_airbridges', 'link_airbridges', 'remove_airbridges']


class EditIn(_In):
    summary: str = Field(min_length=1)
    operations: list[EditOp] = Field(min_length=1, max_length=60)


class PathIn(_In):
    path: str = Field(min_length=1)


class SimDesignIn(_In):
    detail: Literal['summary', 'components', 'shapes'] = 'summary'


class AddPortIn(_In):
    how: Literal['lumped_at_pin', 'wave_at_pin', 'lumped_line']
    component: str | None = None
    pin: str | None = None
    a: list[float] | None = Field(None, min_length=2, max_length=2)
    b: list[float] | None = Field(None, min_length=2, max_length=2)
    width_um: float | None = None
    layer: int | None = None
    name: str | None = None
    impedance_ohm: float | None = None


class PortChangeIn(_In):
    id: str
    name: str | None = None
    impedance_ohm: float | None = None
    renormalize: bool | None = None
    deembed: bool | None = None
    deembed_um: float | None = None


class IdsIn(_In):
    ids: list[str] = Field(min_length=1)


class ListIn(_In):
    items: list[dict[str, Any]]


class RegionIn(_In):
    region: dict[str, Any] | None = None


class SimChange(BaseModel):
    model_config = {'extra': 'forbid'}
    tab: str
    key: str
    value: Any = None
    row: str | None = None  # a table's row key; `key` is then the column


class SimSettingsIn(_In):
    tab: str | None = None


class SetSimIn(_In):
    summary: str = Field(min_length=1)
    changes: list[SimChange] = Field(min_length=1, max_length=80)


class StartSimIn(_In):
    solve: bool = False
    replace_existing: bool = False
    project: str | None = Field(default=None, description="the .aedt path the build writes (its refusal names it): needed with replace_existing, and it must be the project the settings point at, so the user sees which project is replaced")


class JobIn(_In):
    job_id: str


class ResultsIn(_In):
    aedt_path: str


class SetupIn(ResultsIn):
    design: str
    setup: str


class TraceIn(SetupIn):
    sweep: str
    trace: str
    f_min_ghz: float | None = None
    f_max_ghz: float | None = None
    points: int = Field(200, ge=10, le=2000)


class ExportIn(ResultsIn):
    designs: list[str] | None = None


class QueueIn(_In):
    partition: str
    cpus: int = Field(1, ge=1)
    host: str | None = Field(default=None, description="a logged-in cluster: its host name or a unique part of it; hpc_status lists them. Default: the HPC page's 'Run on' cluster, else the only one logged in")


class HpcJobsIn(_In):
    host: str | None = Field(default=None, description='only the jobs on this cluster (a host or part of it); default every cluster')


class JobLogIn(_In):
    job_id: str
    lines: int = Field(200, ge=1, le=5000, description='how many lines from the end of each log file')


class SlurmIn(BaseModel):
    model_config = {'extra': 'forbid'}
    partition: str | None = None
    account: str | None = None
    time: str | None = None
    nodes: str | int | None = None
    ntasks: str | int | None = None
    ntasks_per_node: str | int | None = None
    cpus: str | int | None = None
    mem: str | None = None
    mem_per_cpu: str | None = None


class SubmitIn(_In):
    aedt_path: str
    host: str | None = Field(default=None, description="the cluster (host or a unique part); needed when several are logged in")
    remote_base: str | None = Field(default=None, description="the cluster folder the job's dated folder goes in; default the HPC page's storage place on that cluster")
    slurm: SlurmIn | None = None


class PalaceSubmitIn(_In):
    bundle_dir: str = Field(description="a Palace bundle folder on this computer (palace_bundle's dir)")
    host: str | None = Field(default=None, description="the cluster (host or a unique part); needed when several are logged in")
    remote_base: str | None = Field(default=None, description="the cluster folder the job's dated folder goes in; default the HPC page's storage place on that cluster")
    device: Literal['CPU', 'GPU'] | None = None
    mesh_only: bool | None = None
    slurm: SlurmIn | None = None


class HpcRunIn(_In):
    command: str = Field(min_length=1, description='a shell command that ends by itself (run as bash -lc on the login node: module, squeue, sacct, ls, du, sbatch ...)')
    host: str | None = Field(default=None, description="a logged-in cluster: its host name or a unique part of it; hpc_status lists them. Needed when several are logged in (the user's approval then names it); default the only one logged in")
    timeout_s: float = Field(120, ge=1, le=600)
    lines: int = Field(400, ge=1, le=20000, description='how many lines from the end of stdout and stderr to return')


class HpcPutIn(_In):
    local: str = Field(description='a file or folder on this computer')
    remote: str = Field(description="the cluster path it goes to ('~' is the home folder; folders are made as needed)")
    host: str | None = Field(default=None, description="a logged-in cluster: its host name or a unique part of it; hpc_status lists them. Needed when several are logged in (the user's approval then names it); default the only one logged in")


class HpcGetIn(_In):
    remote: str = Field(description='a file or folder on the cluster')
    local: str = Field(description='where it goes on this computer')
    exclude: list[str] | None = Field(default=None, description="name patterns left out, e.g. ['*.mesh']")
    host: str | None = Field(default=None, description="a logged-in cluster: its host name or a unique part of it; hpc_status lists them. Needed when several are logged in (the user's approval then names it); default the only one logged in")


class RerunIn(JobIn):
    slurm: SlurmIn | None = None


class FetchIn(JobIn):
    dest_dir: str | None = None


class ApiRoutesIn(_In):
    filter: str | None = Field(default=None, description="a part of the path or summary, e.g. 'schematic', 'tracker', 'modules'")


class ApiGetIn(_In):
    path: str = Field(min_length=1, description="an /api/... path from app_api_routes, path parameters filled in")
    query: dict[str, Any] | None = Field(default=None, description='query parameters')
    hpc_host: str | None = Field(default=None, description='for /api/hpc/...: the cluster (several can be logged in)')


class ApiCallIn(ApiGetIn):
    method: Literal['POST', 'PUT', 'PATCH', 'DELETE']
    body: Any = Field(default=None, description='the JSON body')
    summary: str = Field(min_length=1, description='One sentence for the user: what this call does.')


class PalaceResultsIn(_In):
    path: str | None = Field(default=None, description="a Palace bundle folder, its results folder or a results.json; default the last run on this computer")


# The registry

@dataclass(frozen=True)
class Tool:
    """One tool: its name, input model, description for the model, where it runs, approval line and change topics."""

    name: str
    model: type[BaseModel]
    description: str
    side: Literal['server', 'client'] = 'server'
    approval: Callable[[dict], str] | None = None
    changes: tuple[str, ...] = ()
    # A hand-written input schema, for when the model's own schema is not informative enough.
    schema: dict | None = field(default=None)


_EDIT_SCHEMA = {
    'type': 'object',
    'properties': {
        'summary': {'type': 'string', 'description': 'One sentence for the user: what this edit does.'},
        'operations': {
            'type': 'array',
            'description': 'Applied in order to the Design-tab document; all or nothing.',
            'items': {
                'type': 'object',
                'properties': {
                    'op': {'type': 'string', 'enum': ['new_design', 'set_name', 'add_component', 'set_params', 'move', 'remove',
                                                      'rename', 'connect', 'disconnect', 'set_connection_params',
                                                      'place_airbridges', 'link_airbridges', 'remove_airbridges']},
                },
                'required': ['op'],
            },
        },
    },
    'required': ['summary', 'operations'],
}

_EDIT_DOC = """Change the user's Design-tab layout (it is rebuilt and shown at once; the user can undo it from the chat).
Operations (fields besides `op`):
- new_design: tool ('gdsfactory'|'gdswell'|'metal'|'devicelayout'), name? - replaces the whole design with an empty one. Only when the user asked for a new design.
- set_name: name
- add_component: component (library name for the design's tool), id? (letters/digits/_), x?, y? (mm), rotation? (deg), mirror?, params? {name: value}
- set_params: id, params {name: value} (null or '' resets a parameter to the library default)
- move: id, x?, y? (mm), rotation?, mirror?
- remove: id (its connections go too)
- rename: id, new_id
- connect: a {instance, port}, b {instance, port}, kind 'snap' (b is placed against a) or 'route' (a CPW route between them); the result gives the new connection id
- disconnect: id (connection id)
- set_connection_params: id, params {name: value}
- place_airbridges (Qiskit Metal): route (connection id of a CPW route), component? (an airbridge class of the library: one whose name contains 'airbridge'; default the first), spacing_um (along the route's centerline), margin_um (kept from both ends), prefer_straight? (default true: on straight stretches rather than bends; then min_straight_um, the shortest straight one may go on, and straight_clear_um, how far in from its ends, are required), max_move_um? (how far one may move off even spacing to leave a bend; default half the spacing), fit_span? (default true: crossover_length spans the trace and both gaps plus overhang_um each side; overhang_um is then required), params? {name: value} for every airbridge. The app has no default sizes: ask the user for spacing, margin, the straight rule and the overhang (their process's values) if they have not given them. Replaces the route's airbridges. ALWAYS use this for airbridges over a route, never add_component: these are linked to the route, as the Design tab's Airbridges tool puts them (selected, placed again and removed with it there); each is still an ordinary component (AB1, AB2...) that set_params / move / remove work on.
- link_airbridges: route, ids? - link airbridges already over the route (added with add_component, or by hand) to it, as if the tool had put them down; without ids, every airbridge-class component on its centerline that is not linked to it.
- remove_airbridges: route? - remove the route's airbridges (without route: every airbridge put down by the tool)
Returns the new design summary and its build result (ports of each component, errors)."""


def _slurm_text(s: dict | None) -> str:
    """The end of an approval line: the HPC page's Slurm settings, and the ones this call changes."""
    changed = {k: v for k, v in (s or {}).items() if v not in (None, '')}
    text = 'Slurm settings from the HPC page'
    if changed:
        text += f', changed: {", ".join(f"{k}={v}" for k, v in changed.items())}'
    return text + '.'


def _start_simulation_approval(a: dict) -> str:
    """The approval line of start_simulation: what it builds, whether it solves, and what it replaces."""
    text = 'Build the AEDT project'
    if a.get('project'):
        text += f' {a["project"]}'
    if a.get('solve'):
        text += ' and solve it'
    text += ' on this computer with Ansys'
    if a.get('replace_existing'):
        text += f'; replace the existing project {a.get("project") or "(not named: the call will be refused)"} and delete its results'
    return text + '.'


def _hpc_fetch_approval(a: dict) -> str:
    """The approval line of hpc_fetch: which job's results, and where they go."""
    if a.get('dest_dir'):
        where = f' into {a["dest_dir"]}'
    else:
        where = ' next to its local project'
    return f'Download the results of cluster job {a["job_id"]}' + where + '.'


TOOLS: list[Tool] = [
    # the app: documents, tutorials, pages
    Tool('search_app_docs', SearchIn, "Search the app's Knowledge docs (how each solver and module works, its inputs, outputs and tips). Returns matching sections with a snippet; read one with read_app_doc."),
    Tool('read_app_doc', ReadDocIn, 'Read a reference document, or one section of it (a part of a section title is enough).'),
    Tool('find_tutorials', SearchIn, 'Find tutorials matching a task or a problem in plain words. Returns ids, titles and summaries.'),
    Tool('get_app_state', NoIn, "What the user sees now: current page, and the Design tab's design (tool, name, chip, components with their parameters and positions, connections).", 'client'),
    Tool('navigate', NavigateIn, 'Open a page of the app.', 'client'),
    Tool('open_tutorial', TutorialIn, "Open a tutorial: mode 'read' shows the written guide in the Tutorials panel, 'guide' starts the on-screen guided tour (it takes over the screen, so ask first).", 'client'),

    # the Design tab
    Tool('list_components', ToolIn, 'The component library of a layout tool: name, category and a one-line description of each component.'),
    Tool('describe_component', ComponentIn, 'Parameters (name, type, default, unit, label) of one library component.'),
    Tool('list_saved_designs', NoIn, "The designs saved in the user's designs folder (their .design.json and the .py script Simulate loads)."),
    Tool('edit_design', EditIn, _EDIT_DOC, 'client', schema=_EDIT_SCHEMA),

    # the Simulate page: its design (on the backend) and its settings (in the browser)
    Tool('get_simulate_design', SimDesignIn,
         "The design loaded on the Simulate page. detail 'summary': script, errors, chips, layers, region, ports, open ends, junctions, fine-mesh rules, undo state; "
         "'components': each component with its options and pins (middle, normal, width, gap - design units); 'shapes': shape ids, layers, names, bounds."),
    Tool('load_design_in_simulate', PathIn, "Load a design script (.py, e.g. a saved Design-tab design's script from list_saved_designs) into the Simulate page. Runs the script (seconds to minutes) and replaces the design loaded there.",
         approval=lambda a: (f'Load {a["path"]} into Simulate. This runs that Python script as you, with your access to files and the '
                             'network, and replaces the design loaded there. Allow it only for a script you trust.'), changes=('design',)),
    Tool('add_port', AddPortIn,
         "Add a driven port to the Simulate design. how 'lumped_at_pin': a lumped port from a component pin's end to the ground plane (component, pin); "
         "'wave_at_pin': a wave port on the chip / region boundary nearest that pin, centered on its line; 'lumped_line': a lumped port along the line a -> b "
         "(design units, from the signal metal across the gap to ground), width_um wide. Optional name, impedance_ohm (default 50), layer.", changes=('design',)),
    Tool('set_port', PortChangeIn, 'Change a port: name, impedance, renormalize, de-embed (wave ports: deembed_um).', changes=('design',)),
    Tool('remove_ports', IdsIn, 'Remove ports by id.', changes=('design',)),
    Tool('propose_port_mesh', IdsIn, 'Add fine-mesh rules sized for the given ports (by id) - what the Port tool\'s "Fine-mesh selection" does.', changes=('design',)),
    Tool('set_mesh_rules', ListIn, 'Replace the whole fine-mesh rule list (items as get_simulate_design shows them; drop one to remove it).', changes=('design',)),
    Tool('set_open_ends', ListIn, 'Replace the whole open-end list (items as get_simulate_design shows them).', changes=('design',)),
    Tool('set_region', RegionIn, "Set the simulation region (null: the whole chip). {\"method\": \"objects\", \"components\": [names]} keeps those components (their bounding box, ground filled in elsewhere); "
         "{\"method\": \"cut\", \"rect\": [x0, y0, x1, y1]} (design units) keeps that piece, clipped at its edges. Either takes \"extend\": {left, right, top, bottom} (um of extra ground). "
         "Metal cut at a region edge touches that extra ground (shorted there).", changes=('design',)),
    Tool('simulate_undo', NoIn, 'Undo the last edit of the Simulate design (ports, junctions, mesh rules, open ends, booleans).', changes=('design',)),
    Tool('simulate_redo', NoIn, 'Redo the edit undone last on the Simulate design.', changes=('design',)),
    Tool('get_sim_settings', SimSettingsIn,
         'The simulation settings of the design loaded in Simulate (kept per design script). No tab: the simulator, the simulation that will be built, the tabs and their problems. '
         'With tab: its values, its fields (key, label, type, unit, options, limits, help) and table columns with their rows.', 'client'),
    Tool('set_sim_settings', SetSimIn,
         'Change simulation settings: changes [{tab, key, value}] for a field, or [{tab, key: column, row: row key, value}] for a table cell; a table field set as a whole takes a list of rows. '
         'The Simulate page shows them at once; returns the problems the settings then have. The user can undo it from the chat.', 'client'),
    Tool('start_simulation', StartSimIn,
         'Build the Ansys (AEDT) project of the Simulate design with its settings, on this computer - solve: also solve every design after building. '
         'The project goes where the Model tab says (project folder / name). If that project exists and would change, the call fails (naming its path) '
         'unless replace_existing with project set to that path (which deletes it and its results).',
         'client', approval=_start_simulation_approval, changes=('sim-job',)),
    Tool('palace_bundle', NoIn, "Write the Palace bundle (GDS, manifest, runner) of the Simulate design with its Palace settings, as the Simulate page's "
         "Build & send to HPC does. Returns its folder (dir), signals and files; then palace_submit sends it to a cluster.", 'client'),
    Tool('palace_run_local', NoIn, "Write the Palace bundle and solve it on this computer (the local Palace, through WSL on Windows): meshing, "
         "Palace, results - the Simulate page's Run here. One run at a time; follow it with palace_local_status.", 'client',
         approval=lambda a: 'Write the Palace bundle of the Simulate design and solve it on this computer with Palace.', changes=('sim-job',)),
    Tool('palace_local_status', NoIn, "The Palace run on this computer: state (running, done, error), stage, its folder and log tail."),
    Tool('palace_local_cancel', NoIn, 'Stop the Palace run on this computer.', approval=lambda a: 'Stop the Palace run on this computer.', changes=('sim-job',)),
    Tool('palace_results', PalaceResultsIn, "A finished Palace job's answer (results.json: eigenmodes with Q and EPR, S-parameters, capacitance matrices, convergence) "
         "and what came back to view (mesh, fields). path: a bundle or results folder (a fetched cluster job's too); default the last local run."),
    Tool('get_simulation_job', NoIn, "The Ansys job of this computer (a build / solve, or a results export): status, the last lines of its log, its result and the project's paths."),
    Tool('cancel_simulation_job', JobIn, 'Stop the running Ansys job.', approval=lambda a: 'Stop the running Ansys job.', changes=('sim-job',)),

    # results
    Tool('results_index', ResultsIn, "What has been exported from an AEDT project (.aedt path): its designs and their setups, solved or not."),
    Tool('results_setup', SetupIn, 'The results of one setup: convergence passes, mesh statistics, solve time and memory, and per S-parameter trace its range and resonances (dips / peaks).'),
    Tool('sparam_trace', TraceIn, 'One S-parameter trace (e.g. "S(2,1)") of a sweep as magnitude (dB) and phase (deg), resampled to `points` between f_min_ghz and f_max_ghz.'),
    Tool('export_results', ExportIn, 'Export the results of an AEDT project (all designs, or those named) with a background, non-graphical Ansys session - what the Results page\'s "Export results" does.',
         approval=lambda a: f'Open {a["aedt_path"]} in a background Ansys session and export its results.', changes=('sim-job',)),

    # the clusters (through the browser: the HPC logins may live in their own process). Several can be logged in at once.
    Tool('hpc_status', NoIn, "Every cluster login (several can be logged in at once): per host its state, user, site partitions "
         "and Palace setup, your Slurm accounts and storage places; which host the HPC page runs on (page_host); the Slurm settings saved on the HPC page "
         "(they belong to that host). Call it first and tell the user which clusters are logged in.", 'client'),
    Tool('hpc_queue', QueueIn, 'The queue of a partition on one cluster: running and pending jobs, free nodes / cores, an estimate of the wait for `cpus` cores.', 'client'),
    Tool('hpc_jobs', HpcJobsIn, "The user's cluster jobs on every cluster (each with its host), as the HPC page lists them (state, time, paths), refreshed from each logged-in cluster.", 'client'),
    Tool('hpc_job_log', JobLogIn, "The last `lines` lines of a cluster job's Slurm output and error files (read on the job's own cluster).", 'client'),
    Tool('hpc_submit', SubmitIn, "Submit a local AEDT project to a cluster (host) with the HPC page's settings: on the page's own cluster its remote folder and Slurm settings, "
         "on another that cluster's site defaults (partition, account, setup lines) and storage place. slurm overrides some of them for this job; remote_base picks the folder.",
         'client', approval=lambda a: f'Submit {a["aedt_path"]} to {a.get("host") or "the cluster"} with the {_slurm_text(a.get("slurm"))}'),
    Tool('palace_submit', PalaceSubmitIn, "Submit a Palace bundle (palace_bundle) to a cluster (host): the HPC page's Palace settings (setup lines, command, device) on its own cluster, "
         "the cluster's site defaults elsewhere; slurm, device and mesh_only override them. It becomes an ordinary cluster job (hpc_jobs, hpc_job_log, hpc_fetch).",
         'client', approval=lambda a: f'Submit the Palace bundle {a["bundle_dir"]} to {a.get("host") or "the cluster"} with the {_slurm_text(a.get("slurm"))}',
         changes=('sim-job',)),
    Tool('hpc_run', HpcRunIn, "Run one shell command on a cluster's login node (bash -lc, as `ssh host 'command'` would) and get its exit code, stdout and stderr: "
         "squeue / sacct / sinfo, module avail, ls / du / cat of run folders, a quick sbatch. It must end by itself (timeout_s, at most 10 minutes); "
         "nothing interactive. Respect the cluster's rules: no heavy computation on the login node.",
         'client', approval=lambda a: f'Run on {a.get("host") or "the only logged-in cluster"}: {a["command"][:300]}'),
    Tool('hpc_put', HpcPutIn, 'Upload a file or folder from this computer to a cluster over SFTP (one transfer through the app).', 'client',
         approval=lambda a: f'Upload {a["local"]} to {a.get("host") or "the only logged-in cluster"}:{a["remote"]}.'),
    Tool('hpc_get', HpcGetIn, 'Download a file or folder from a cluster to this computer over SFTP.', 'client',
         approval=lambda a: f'Download {a.get("host") or "the only logged-in cluster"}:{a["remote"]} to {a["local"]}.'),
    Tool('hpc_cancel', JobIn, 'Cancel a cluster job.', 'client', approval=lambda a: f'Cancel cluster job {a["job_id"]}.'),
    Tool('hpc_fetch', FetchIn, "Download a finished cluster job's results next to its local project (or into dest_dir).", 'client',
         approval=_hpc_fetch_approval),
    Tool('hpc_rerun', RerunIn, 'Run a finished cluster job again, with changed Slurm settings if given (e.g. more time or memory after a timeout).', 'client',
         approval=lambda a: f'Run cluster job {a["job_id"]} again with the {_slurm_text(a.get("slurm"))}'),

]

TOOLS += [
    # the app's REST API as it is (app_api.py): what has no tool of its own
    Tool('list_app_tabs', NoIn, "The QuDeS browser tabs open now: id, workspace (a tab kept separate has its own Simulate design), page, when last heard "
         "from, and which is this chat's own. Every browser-side tool takes app_tab to act on another one."),
    Tool('app_api_routes', ApiRoutesIn, "The app's REST routes (method, path, summary, parameters, body fields) - Schematic, GDS 4 Fab, Modules, the "
         "Simulation Tracker, settings, Palace, HPC and more - for what has no dedicated tool. DRC, login, terminal, file-dialog and assistant routes "
         "are not open."),
    Tool('app_api_get', ApiGetIn, "GET one of the app's routes (app_api_routes) and return its status and JSON or text body, as curl would. "
         "Prefer a dedicated tool where one exists."),
    Tool('app_api_call', ApiCallIn, "POST / PUT / PATCH / DELETE one of the app's routes (app_api_routes) with a JSON body: anything a page's button "
         "does through the API. Open pages may need a refresh to show it; prefer a dedicated tool where one exists.",
         approval=lambda a: f'{a["method"]} {a["path"]}: {a["summary"]}', changes=('design', 'sim-job')),
]

BY_NAME = {t.name: t for t in TOOLS}


def _strip_titles(node, names: bool = False) -> None:
    """Remove every 'title' key from a JSON schema, in place. Pydantic's titles only repeat the field names.

    `names` is True for a mapping whose keys are names (``properties``, ``$defs``): a field named 'title' stays.
    """
    if isinstance(node, dict):
        if not names:
            node.pop('title', None)
        for key, child in node.items():
            _strip_titles(child, not names and key in ('properties', '$defs'))
    elif isinstance(node, list):
        for child in node:
            _strip_titles(child)


def _schema(model: type[BaseModel]) -> dict:
    """The JSON schema of an input model, without titles."""
    schema = model.model_json_schema()
    schema.pop('title', None)
    _strip_titles(schema)
    return schema


# Tools that only read. Claude Code may run them without asking.
READ_ONLY = frozenset({'search_app_docs', 'read_app_doc', 'find_tutorials', 'get_app_state', 'list_components', 'describe_component',
                       'list_saved_designs', 'get_simulate_design', 'get_sim_settings', 'get_simulation_job', 'results_index',
                       'results_setup', 'sparam_trace', 'hpc_status', 'hpc_queue', 'hpc_jobs', 'hpc_job_log',
                       'palace_local_status', 'palace_results', 'list_app_tabs', 'app_api_routes', 'app_api_get'})

# Every browser-side tool takes this extra argument. mcp.py takes it out before the tool sees its input.
APP_TAB = 'app_tab'
_APP_TAB_SCHEMA = {'type': 'string', 'description': 'run it in this open QuDeS browser tab (list_app_tabs) instead of the tab of this chat'}
_APPROVAL_NOTE = ' Costly or hard to undo: the user is asked before it runs.'


def mcp_tools() -> list[dict]:
    """Return the tools as MCP's tools/list gives them, in the registry's order."""
    listed = []
    for t in TOOLS:
        description = t.description
        if t.approval:
            description += _APPROVAL_NOTE
        if t.schema:
            schema = json.loads(json.dumps(t.schema))  # a deep copy, since the app_tab property is added below
        else:
            schema = _schema(t.model)
        if t.side == 'client':
            schema.setdefault('properties', {})[APP_TAB] = _APP_TAB_SCHEMA
        listed.append({'name': t.name, 'description': description, 'inputSchema': schema,
                       'annotations': {'readOnlyHint': t.name in READ_ONLY, 'destructiveHint': bool(t.approval),
                                       'openWorldHint': t.name.startswith('hpc_')}})
    return listed


def get(name: str) -> Tool | None:
    """Return the tool of this name, or None."""
    return BY_NAME.get(name)


def _keep_given_nulls(full: Any, given: Any, top: bool = False) -> Any:
    """`full` (None values dropped) with the nulls the caller wrote inside nested values put back, from `given`.

    A null at the top level of a tool's input still counts as not given.
    """
    if isinstance(full, dict) and isinstance(given, dict):
        out = {k: _keep_given_nulls(v, given.get(k)) for k, v in full.items()}
        if not top:
            out.update({k: None for k, v in given.items() if v is None})
        return out
    if isinstance(full, list) and isinstance(given, list) and len(full) == len(given):
        return [_keep_given_nulls(a, b) for a, b in zip(full, given)]
    return full


def validate(name: str, args: Any) -> tuple[dict | None, str | None]:
    """Check a tool's input against its model.

    Returns
    -------
    tuple
        ``(input, None)`` with None values dropped when the input is valid, else ``(None, message)`` with an error
        message for the model.
    """
    t = BY_NAME.get(name)
    if t is None:
        return None, f'Unknown tool {name!r}.'
    try:
        parsed = t.model.model_validate(args if isinstance(args, dict) else {})
        return _keep_given_nulls(parsed.model_dump(exclude_none=True), parsed.model_dump(exclude_unset=True), top=True), None
    except ValidationError as exc:
        return None, json.dumps({'INVALID_INPUT': json.dumps(args), 'errors': exc.errors(include_url=False)}, default=str)


# Server tools

def run(name: str, args: dict, ctx: dict | None = None) -> Any:
    """Run a server tool, dispatched to the module that implements it.

    Parameters
    ----------
    name : str
        The tool.
    args : dict
        Its validated input.
    ctx : dict, optional
        ``{'tab', 'workspace'}`` of the chat that called it (``mcp.py``).

    What a tool computes here is the assistant's: the Simulation Tracker marks the runs it records so
    (``services/actor.py``).
    """
    from backend.services import actor
    token = actor.use(actor.ASSISTANT)
    try:
        return _run(name, args, ctx or {})
    finally:
        actor.reset(token)


def _run(name: str, args: dict, ctx: dict) -> Any:
    """Run a server tool for run(), as the assistant."""
    if name == 'list_app_tabs':
        return _list_app_tabs(ctx)
    if name in ('app_api_routes', 'app_api_get', 'app_api_call'):
        from backend.services.assistant import app_api
        if name == 'app_api_routes':
            return app_api.routes(args.get('filter'))
        return app_api.request(args.get('method', 'GET'), args['path'], args.get('query'), args.get('body'),
                               ctx.get('workspace'), args.get('hpc_host'))
    if name == 'search_app_docs':
        hits = knowledge.search_docs(args['query'])
        if hits:
            return hits
        return {'result': 'Nothing found; try other words.', 'documents': knowledge.list_docs()}
    if name == 'read_app_doc':
        return knowledge.read_doc(args['doc'], args.get('section'))
    if name == 'find_tutorials':
        matches = knowledge.find_tutorials(args['query'])
        if matches:
            return matches
        return {'result': 'No tutorial matches; try other words.'}
    if name == 'list_components':
        from backend.services.layout import manager
        return [{'name': e['name'], 'category': e.get('category'), 'doc': e.get('doc') or ''}
                for e in manager.library(args['tool']) if not e.get('internal')]
    if name == 'describe_component':
        from backend.services.layout import manager
        entry = next((e for e in manager.library(args['tool']) if e['name'] == args['name']), None)
        if entry is None:
            return {'error': f"No component {args['name']!r} in the {args['tool']} library; see list_components."}
        return entry
    if name == 'list_saved_designs':
        from backend.services.layout import files
        return {'directory': str(files.layouts_dir()), 'documents': files.list_documents(None)}
    if name in ('palace_local_status', 'palace_local_cancel', 'palace_results'):
        from backend.services.palace import local_run, results_view
        if name == 'palace_local_status':
            return local_run.status()
        if name == 'palace_local_cancel':
            return local_run.cancel()
        path = args.get('path') or local_run.status().get('dir')
        if not path:
            return {'error': 'No Palace run on this computer in this session: give the path of a bundle or results folder.'}
        return results_view.summary(path)
    if hasattr(simulate, name):
        return getattr(simulate, name)(**args)
    if hasattr(results, name):
        return getattr(results, name)(**args)
    raise KeyError(name)


def _list_app_tabs(ctx: dict) -> list[dict]:
    """The open browser tabs, most recently heard from first, with this chat's own tab marked."""
    import time

    from backend.services.assistant import bridge
    now = time.time()
    listed = []
    for tab in sorted(bridge.tabs(), key=lambda t: -t.seen):
        entry = {'id': tab.id, 'workspace': tab.workspace, 'page': tab.page, 'seen_s_ago': round(now - tab.seen, 1)}
        if tab.id == ctx.get('tab'):
            entry['this_chat'] = True
        listed.append(entry)
    return listed
