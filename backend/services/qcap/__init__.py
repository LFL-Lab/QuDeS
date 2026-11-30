"""QCap in the app: SQuADDS's graph network for the capacitance matrix of a planar layout, and its Q3D training data.

QCap (LFL-Lab, https://huggingface.co/SQuADDS/QCap, MIT license) reads a planar layout, with ground on GDS layer 1/0
and conductors on 1/10, and returns the full Maxwell capacitance matrix, ground first. It solves a coarse thin-film
method of moments twice, extrapolates the two, and corrects that physics prior with networks trained on the Ansys Q3D
designs of SQuADDS_PlanarCapacitance (CC-BY-4.0). Those designs share one stack: 350 um silicon (eps_r 11.45),
zero-thickness metal, one chip face. QCap-Fast replaces the solves with a learned prior and is meant only for the
component families it was trained on.

The modules::

    store.py     where the model files and the dataset tables live (<app>/user_data/squadds/QCap and
                 .../PlanarCapacitance), and their sha256-checked download (a user action, never at startup)
    geometry.py  the conductors of a Design-tab build around picked components (polygon and net bookkeeping only)
    layout.py    those conductors to a QCap GDS, QCap's bodies mapped back onto the app's nets, and a dataset GDS read
    solve.py     one QCap solve of those conductors, with notes where the layout leaves QCap's training range
    estimate.py  the Modules > QCap capacitance entry point, from a built design and picked components to a Maxwell
                 matrix
    worker.py    the long-lived child process that holds torch and the loaded models (JSON lines on stdin / stdout)
    host.py      starts and talks to that process from the API, so torch never loads into the API process
    dataset.py   the dataset tables read with SQuADDS's own PlanarCapacitanceDB: families, designs, Q3D matrices
    compare.py   one dataset design solved by QCap beside its Q3D matrix
"""
