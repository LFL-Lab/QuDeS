"""SQuADDS in the Design tab: from target Hamiltonian parameters to Qiskit Metal components.

SQuADDS (LFL-Lab, https://github.com/LFL-Lab/SQuADDS) is a database of simulated superconducting-qubit geometries:
TransmonCross qubits with Q3D capacitance matrices, and quarter-wave resonators coupled through a CoupledLineTee with
HFSS eigenmode results. It comes with the code that turns them into Hamiltonian parameters (qubit frequency,
anharmonicity, coupling g, resonator frequency, linewidth kappa), finds the designs closest to a set of targets, and
scales the closest one onto the targets.

The modules::

    systems.py    what can be asked for: the systems, their targets (units, defaults) and metrics, with no heavy imports
    store.py      where the database lives (inside the app folder, ``app_paths.squadds_dir()``), its download (a user action with
                  progress, never at startup) and the environment that keeps every library cache in that folder
    library.py    the database as dataframes and the queries on it, with SQuADDS's own Analyzer and
                  ScalingInterpolator (runs in the worker, because importing SQuADDS takes several seconds)
    worker.py     the long-lived child process that holds library.py (JSON lines on stdin / stdout)
    host.py       starts and talks to that process from the API
    to_design.py  a found design as Design-tab instances and a route (Qiskit Metal tool), or applied to one there

SQuADDS's own ``SQuADDS_DB`` is never constructed. It asks the Hugging Face Hub for the list of configurations every
time, so it cannot work offline, and it deletes the Hugging Face datasets cache in the home folder. The database files
are read directly instead and handed to its ``Analyzer`` through a stand-in with the attributes it reads.
"""
