"""Surface (TLS) loss of planar superconducting lines and pads.

The surface loss is the share of the electric energy that sits in the nm-thin lossy layers at the metal-air (MA),
metal-substrate (MS) and substrate-air (SA) interfaces, together with the quality factor and T1 bound it gives,
1/Q = sum_i p_i tan(delta_i).

There are two ways to compute it, both for the Surface loss module of the Modules page.

analytic
    Instant. Conformal mapping of zero-thickness metal on a thick substrate, with the edge singularity cut off at a
    distance from each metal edge.
palace_xsec
    A 2D electrostatic cross-section solved by Palace on this computer, with finite metal thickness and substrate and
    Palace's interface-dielectric postprocessing (its surface-Q.csv).
"""
