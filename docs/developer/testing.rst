Testing
=======

``TESTING.md`` in the repository root is the full guide. It has the feature-to-tests map, the end-to-end rules and the
setup of the layout environment. This page summarizes it.

The tests are written as specifications. Every test file opens with a header that says what the feature is and its
rules, and test names state the behavior. To learn a feature, read its tests first, then the source.

Test layers
-----------

.. list-table::
   :header-rows: 1
   :widths: 24 30 46

   * - Layer
     - Where
     - Command (from the repository root)
   * - Backend unit and API (pytest)
     - ``backend/tests/unit``, ``backend/tests/integration``
     - ``uv run pytest -q -p no:cacheprovider``. Nothing needs to be running, and ``fake_aedt.py`` fakes Ansys.
   * - Real AEDT (marker ``aedt``)
     - ``backend/tests/aedt``
     - ``uv run pytest -m aedt``. Needs a real, graphical AEDT. Skipped by default.
   * - Frontend unit and component (Vitest, jsdom)
     - ``frontend/src/**/*.test.*``
     - ``cd frontend && npm test``. The API client is mocked.
   * - End to end (Playwright, Chromium)
     - ``frontend/e2e/*.spec.js``
     - ``cd frontend && npm run test:e2e:isolated``. Starts its own backend and Vite.

Backend coverage is ``uv run pytest -q -p no:cacheprovider --cov=backend --cov-report=term-missing:skip-covered``.
Frontend coverage is ``npm run test:coverage``.

Directed tests
--------------

Test the feature you changed, not the whole suite after every change. Find the feature's row in the feature-to-tests
map of ``TESTING.md`` and run those files.

.. code-block:: bash

   uv run pytest -q -p no:cacheprovider backend/tests/unit/test_layout_document.py
   cd frontend && npx vitest run src/utils/layoutDoc.test.js
   cd frontend && npm run test:e2e:isolated -- e2e/layout.spec.js

A pure refactor should leave every test of the touched modules passing unchanged. If you have to change a test to make
a refactor pass, the behavior changed.

End-to-end rules
----------------

* Never point the end-to-end tests at the app you are using (ports 5174 and 8767). The specs load designs into the
  backend, replace the loaded design and save edits. ``test:e2e:isolated`` starts a separate backend and Vite on
  ``E2E_API_PORT`` and ``E2E_WEB_PORT`` (8867 and 5274 by default) with a scratch ``ANSYS_SIM_STATE_DIR``.
* To run several suites at once, give each its own ports and its own ``--output`` folder.
* Specs run serially, because each design load runs a Qiskit Metal script.
* No test uses real AEDT or real SSH. AEDT builds are covered by ``fake_aedt`` unit tests, and HPC and simulation jobs
  by mocked routes.
* Native file dialogs are answered in the test. The isolated backend runs with ``QUDES_NO_NATIVE_DIALOGS=1``, so a
  picker a spec forgot to answer raises ``NativeDialogsDisabled`` instead of waiting for a person.
* Everything a run writes goes into ``user_data/e2e/`` inside the app folder.

Other rules
-----------

A test that finds a bug asserts the correct behavior and is marked as an expected failure (``xfail(strict=True)``,
``it.fails``, ``test.fail``) until the bug is fixed. The strict marker then fails the run, so the marker is removed with
the fix. Do not remove a marker to make a run green unless the bug is fixed.

The Component Builder evaluates sketches twice, in ``backend/services/sketch`` and in ``frontend/src/sketch``. Both
are held to ``backend/tests/fixtures/sketch_golden.json``. After an intended change, regenerate it from Python and let
the JavaScript tests check the port:

.. code-block:: bash

   UPDATE_GOLDEN=1 uv run pytest backend/tests/unit/test_sketch_model.py -k golden
   cd frontend && npx vitest run src/sketch

Tests that need the layout environment, Julia or another optional tool skip themselves when it is missing.
