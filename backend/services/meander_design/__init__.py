"""Modules > Meander resonator, "From the design": a design's meandered CPW resonator mapped onto L. Chen's model.

The network is Chen's (``services/chen_meander.py``). This package only reads a design to fill its inputs: ``measure``
finds the CPW pieces in the metal, ``extract`` finds the meander and the connecting lines, ``xsec`` gives
the per-unit-length L and C from 2D cross-sections (Palace), ``compose`` joins the connecting lines to Chen's network, and ``job``
runs it in the background for the page.
"""
