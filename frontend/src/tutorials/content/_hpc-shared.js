// Shared selectors and requirements for the HPC tutorials (hpc.js and its parts).
// Hooks used: data-tour="hpc-..." attributes in pages/Hpc.jsx, components/HpcLogin.jsx, RemoteBrowser.jsx and
// ResweepPanel.jsx; plus existing aria-labels / roles (Storage, Subfolder, Partition, Account, Solve, ...).

export const SUBMIT_CARD = '[data-tour="hpc-submit-card"]'
export const JOBS_CARD = '[data-tour="hpc-jobs-card"]'
export const LOGIN_CARD = '[data-tour="hpc-login-card"]'
export const CONN = '.hpc-conn'
// The status badge while connected.
export const CONN_ON = '.hpc-conn.on'
export const CONNECT = '[data-tour="hpc-connect"]'
export const AEDT_PATH = '[data-tour="hpc-aedt-path"]'
export const PARTITION = '[data-tour="hpc-partition"]'
export const QUEUE = '[aria-label="Jobs ahead in the queue"]'
export const PREVIEW = '[data-tour="hpc-preview"]'
export const SUBMIT = '[data-tour="hpc-submit"]'
export const SCRIPT = '[data-tour="hpc-script"]'
export const RESOURCES_GROUP = '.hpc-resources-group'
export const JOBS_REFRESH = '[data-tour="hpc-jobs-refresh"]'
export const PROBLEMS = '[aria-label="Job settings to fix"]'
export const USER = '[data-tour="hpc-user"]'
export const PASSWORD = '[data-tour="hpc-login-card"] [aria-label="Password"]'
// The question box of a login (unknown host, key passphrase) and its Send button.
export const PROMPT = '[data-tour="hpc-login-prompt"]'
export const PROMPT_SEND = '[data-tour="hpc-prompt-send"]'
export const TERMINAL_BTN = '[data-tour="hpc-terminal-toggle"]'
export const TERMINAL = '.hpc-terminal'
export const STORAGE = '[aria-label="Storage"]'
export const LAST_BUILD = '[data-tour="hpc-last-build"]'
export const SOLVE_SELECT = 'select[aria-label="Solve"]'
export const EXTRA = '[data-tour="hpc-extra-sbatch"]'
export const LOGS = '[data-testid="job-logs"]'
export const DL_START = '[data-tour="hpc-dl-start"]'
export const SWEEP_SUBMIT = '[data-tour="hpc-sweep-submit"]'

// The newest job is the first row of the Jobs table.
export const ROW1 = 'table.hpc-jobs tbody tr:first-child'
export const ROW1_STATE = `${ROW1} .hpc-state`
export const ROW1_RESULTS = `${ROW1} [data-tour="hpc-job-results"]`
export const ROW1_BTN = (name) => `${ROW1} [data-tour="hpc-job-${name}"]`

export const DOWNLOAD_PROMPT = '[data-testid="download-prompt"]'
export const DOWNLOAD_FOLDER = '[data-testid="download-prompt"] input[aria-label="Download folder"]'
export const SWEEP_PANEL = '[data-testid="resweep-panel"]'
export const IN_SWEEP = (label) => `${SWEEP_PANEL} [aria-label="${label}"]`

// A line of the Jobs table for requirements: "the first job is <state>".
export const rowIs = (state) => ({ text: { sel: ROW1_STATE, includes: state } })
// Done when a submit has put the new job on top of the Jobs table.
export const ROW1_SUBMITTED = { text: { sel: ROW1_STATE, matches: 'PENDING|RUNNING|UPLOADING' } }
// The login form (Host, Port, User, Password, Private key, Connect); it shows while no cluster is logged in.
export const LOGIN_FORM = '[role="group"][aria-label="Connect to host"]'
// Done when the login has ended: its line (with the status badge) has left the Logins list and the form is back.
export const SHOWS_LOGGED_OUT = { all: [{ gone: CONN }, { appear: LOGIN_FORM }] }

// `do` for a login question box: type the answer and click Send.
export const answer = (value) => [{ fill: `${PROMPT} input`, value }, { click: PROMPT_SEND }]

// Requirements. `route` makes the tour go to the HPC page before checking.
export const LOGGED_IN = {
  route: '/hpc',
  check: { appear: CONN_ON },
  message: 'Log in to the cluster first: on **HPC** fill in **Host**, **User** and **Password** and click **Connect** (see "Log in to the cluster").',
  tutorial: 'hpc-connect',
}

export const HAS_JOB = {
  route: '/hpc',
  check: { appear: 'table.hpc-jobs tbody tr' },
  message: 'You need a submitted job: on **HPC** click **Submit to Slurm** and wait for a row in the **Jobs** table (see "Submit an Ansys (AEDT) project").',
  tutorial: 'hpc-submit-ansys',
}

export const HAS_COMPLETED_JOB = {
  route: '/hpc',
  check: rowIs('COMPLETED'),
  message: 'The newest job in **Jobs** has to be **COMPLETED**. Submit a job, wait until it finishes and press **Refresh** (see "Watch, cancel and clean up jobs").',
  tutorial: 'hpc-monitor-jobs',
}

// A regular expression for "ends in .aedt" that tolerates quotes added by Windows' "Copy as path".
export const ENDS_AEDT = '\\.aedt"?\\s*$'
