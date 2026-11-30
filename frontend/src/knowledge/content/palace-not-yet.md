---
id: palace-not-yet
title: Magnetostatic and Transient (not runnable yet)
section: palace
order: 9
summary: The two Palace types whose settings exist on the Simulate page but cannot be submitted yet - what they solve and what they will give.
module: /simulate
code: frontend/src/sim/simSchema.js, backend/services/palace/manifest.py
status: Settings only
---

## Input

The settings are on the Simulate page and are kept with the design, but a run is refused until the backend writes
their configuration.

- **Magnetostatic**: one current source per signal body; mesh and solver settings as the other types.
- **Transient**: an excitation (sinusoid, Gaussian, differentiated or modulated Gaussian, ramp, smooth step) at a
  frequency and pulse width; simulated time, time step, save interval, time integrator (generalized-α, ARKODE, CVODE,
  Runge-Kutta).

## What is done (in Palace)

### Magnetostatic

With $\mathbf B = \nabla\times\mathbf A$ and no time dependence, for each source $j$ a unit surface current is imposed
and Palace solves

$$\nabla\times\mu_r^{-1}\nabla\times\mathbf A = \mu_0\mathbf J_s^{(j)}$$

on edge elements; the inductance matrix follows from the magnetic energy, $L_{ij} = \int \mu^{-1}\mathbf B^{(i)}\cdot\mathbf B^{(j)}\,dV$
for unit currents. Superconducting metal is a perfect conductor (field excluded). It gives the self and mutual
inductances of loops and lines in 3D.

### Transient

The second-order time-domain wave equation

$$\varepsilon\,\frac{\partial^2\mathbf E}{\partial t^2} + \sigma\,\frac{\partial\mathbf E}{\partial t} + \nabla\times\mu^{-1}\nabla\times\mathbf E = -\frac{\partial\mathbf J}{\partial t}$$

with the excitation on a port, stepped in time; port voltages and currents over time, fields at saved steps.

## Output

When runnable:

- Magnetostatic: the inductance matrix of the signal bodies (`terminal-M.csv`).
- Transient: port voltages and currents against time, saved fields.

## References

- Palace, [problem types](https://awslabs.github.io/palace/stable/guide/problem/) (Magnetostatic, Transient).
