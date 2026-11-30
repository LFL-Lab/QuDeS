QuDeS developer guide
=====================

QuDeS (Quantum Device Design and Simulation) is a local web app for superconducting quantum chips. It takes a
device from a circuit sketch to a chip layout, through an electromagnetic simulation, and back to circuit parameters.
Layouts are built with Qiskit Metal, gdsfactory, gdswell or DeviceLayout.jl. Simulations run in Ansys AEDT or AWS
Palace, on this computer or on a Slurm cluster. Beside them sit the Modules page (quantization, transmon design,
coherence, surface loss, the meander resonator model and QCap capacitance) and a design rule check (DRC).

This guide is for people who change the code. It explains which processes run, how they talk to each other, where
each feature lives in the backend and the frontend, how to test a change, and the conventions the code follows. The
user's side of the app is described in the repository's ``README.md``, in the Knowledge docs and in the in-app
tutorials.

.. toctree::
   :maxdepth: 2
   :caption: Contents

   overview
   getting-started
   architecture/index
   testing
   conventions
   api/index
