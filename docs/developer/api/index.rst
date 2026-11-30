API reference
=============

The backend reference below is generated from the code's docstrings by ``sphinx.ext.autosummary``, one page per
module, recursively. The frontend has no generated reference. Its JSDoc comments are the source of truth, and
:doc:`frontend` lists the main modules.

.. toctree::
   :maxdepth: 1

   frontend

Backend servers
---------------

.. autosummary::
   :toctree: generated
   :recursive:

   backend.main
   backend.run
   backend.hpc_server
   backend.assistant_server
   backend.drc_service

Routes
------

.. autosummary::
   :toctree: generated
   :recursive:

   backend.api

Services
--------

.. autosummary::
   :toctree: generated
   :recursive:

   backend.services
