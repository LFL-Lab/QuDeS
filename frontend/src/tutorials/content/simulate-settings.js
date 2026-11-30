// Section: Simulate - settings. The tabbed settings panel under the viewer: tabs, which simulation is built,
// the Model & GDS tab, every simulation's settings (Maxwell 3D, Q3D, Q2D, Eigenmode, Driven Modal), the cross-section line, validation and
// settings files. Building, saving states, the Palace engine and results are in simulate-build.js.
// The tutorials live in the _simulate-settings-*.js parts; selectors use data-tour hooks in SimSettings.jsx.
import general from './_simulate-settings-general.js'
import solvers from './_simulate-settings-solvers.js'
import driven from './_simulate-settings-driven.js'
import xsection from './_simulate-settings-xsection.js'

export default {
  id: 'simulate-settings',
  order: 6,
  title: 'Simulate: settings',
  icon: 'SlidersHorizontal',
  summary: 'Configure a simulation: the settings tabs, the project and model, each solver, sweeps and ports, and validation.',
  tutorials: [...general, ...solvers, ...driven, ...xsection],
}
