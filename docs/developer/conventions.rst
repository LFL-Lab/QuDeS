Coding conventions
==================

Python docstrings
-----------------

Python code uses NumPy-style docstrings. Sphinx reads them with ``sphinx.ext.napoleon``, so the API reference shows
them as written. Every module opens with a docstring that says what the module is for and how it fits in. That text
is what :doc:`architecture/services` summarizes, so keep it current.

.. code-block:: python

   def resonance_ghz(length_um: float, eps_eff: float) -> float:
       """Fundamental frequency of an open quarter-wave line.

       Parameters
       ----------
       length_um : float
           Line length in micrometers.
       eps_eff : float
           Effective permittivity of the line.

       Returns
       -------
       float
           The frequency in GHz.
       """

Use the ``Parameters``, ``Returns``, ``Raises``, ``Notes`` and ``Examples`` sections as needed. Give units in the
description when the name does not carry them. Leave out sections that would say nothing.

JavaScript docs
---------------

JavaScript uses JSDoc comments (``/** ... */``) on exported functions, hooks and components, with ``@param`` and
``@returns`` and their types. A file opens with a comment that says what the module is for. JSDoc in the source is the
reference for the frontend. :doc:`api/frontend` only lists the main modules.

Names with units
----------------

A number with a unit carries the unit in its name: ``width_um``, ``length_mm``, ``freq_ghz``, ``timeout_s``,
``POLL_MS``, ``CALL_TIMEOUT_S``. Settings and JSON fields follow the same rule (``mesh_um``, ``impedance_ohm``). Design
coordinates are in millimeters in the design payload and in micrometers in GDS and most services. AEDT model units
are millimeters, so ``ansys_build.py`` converts on the way in and out.

Comments explain why
--------------------

A comment says why the code does what it does: the constraint, the measurement or the bug it avoids. It does not
restate what the next line does. When a choice rests on a measurement, give the number you measured and what it
was measured on.

Refactors keep behavior identical
---------------------------------

A refactor for readability changes names, structure and comments, never behavior. Routes, response shapes, file
formats, defaults and error messages stay the same. The tests of the touched feature must pass unchanged (see
:doc:`testing`). A behavior change belongs in its own commit with its own tests.

Commits
-------

Make small commits, one logical change each, as you go. Each commit message explains what changed and why, in the
`Conventional Commits <https://www.conventionalcommits.org/>`_ form (``feat(design): ...``, ``fix(installer): ...``,
``docs(developer): ...``). Test a change before you commit it.

Commit messages, pull requests, issues, code and files never carry AI attribution. That means no
``Co-Authored-By`` lines naming an AI, no "Generated with" footers, and no comments or headers saying code was written
or assisted by an AI. The author and committer are whatever the repository's git config says.

Branches and releases
---------------------

``main`` holds the released versions, each tagged ``vX.Y.Z``; send pull requests against ``main``. A release is a
``chore(release): vX.Y.Z`` commit that bumps the version in ``pyproject.toml``, ``uv.lock`` and the frontend's ``package.json`` and
``package-lock.json``, followed by the tag and the installer build. The repository ``README.md`` has the details.

Data and files
--------------

* Everything the app makes stays inside the app folder. New folders go through ``backend/services/app_paths.py``.
* Files the app generates, such as components, templates and design scripts, must still work when a person edits
  them by hand.
* Writes that another process may read at the same time go through ``services/atomic.py``.
* A new background job is added to ``RUNNERS`` in ``backend/api/jobs.py`` (see :ref:`flow-busy`).
* Site-specific settings belong in ``site.json`` (``services/site_config.py``), never in code.
