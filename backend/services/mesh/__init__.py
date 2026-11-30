"""The initial mesh of a design, shown on the Mesh page and independent of any solver.

The package is split by stage:

- ``spec.py`` turns a design and the mesh settings into the mesh spec: geometry, nets, mesh settings and fine-mesh rules.
- ``mesher.py`` turns the spec and the GDS into ``mesh.msh`` with Meshwell. It runs in the mesh environment and ships
  with the Palace bundles.
- ``local.py`` runs the mesh job on this machine and owns the ``<project>_mesh`` folder.
- ``export.py`` turns ``mesh.msh`` into the viewer's arrays. It runs in the mesh environment.
- ``view.py`` decides what the viewer shows: groups, surfaces and sections.
"""
