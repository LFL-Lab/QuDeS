Architecture
============

The backend is a FastAPI app in ``backend/``. ``backend/main.py`` creates it, installs the middleware (LocalGuard,
the workspace and actor context, CORS for local pages) and includes one router per module of ``backend/api``. Routes
are thin. The work happens in ``backend/services``, which the routers, the side servers, the worker processes and the
tests all import.

The frontend is a React app in ``frontend/src`` that talks to the backend only through ``api/client.js``.

.. toctree::
   :maxdepth: 2

   services
   frontend
   flows
   security
