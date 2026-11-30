// The simulation settings schema: the one place that defines every field shown in the settings tabs under the viewer,
// with its default, units and validation.
//
// The model: the geometry, possibly boolean-edited, is written to GDS, and each Ansys design imports that GDS layer by
// layer with an elevation and thickness per layer, like pyaedt's modeler.import_gds_3d. Nothing here comes from Qiskit
// Metal's Ansys renderers. Only plain geometry (layers, junction shapes, pin locations, chip thickness) is taken from
// the loaded design.
//
// Field types:
//   text, number, select, checkbox   Scalar values.
//   table                            A list of rows whose `columns` are fields. `rowsFrom` seeds fixed rows from the
//                                    design (no adding or removing); otherwise the user adds the rows.
// Optional on any field: unit, min, max, integer, help, placeholder, optional (blank allowed), when(values) (whether it
// shows) and wide (spans the full row).

const BASIS_ORDER = [
  { value: '1', label: 'First order' },
  { value: '2', label: 'Second order' },
  { value: '0', label: 'Zero order' },
  { value: '-1', label: 'Mixed order' },
]

const BOX_BOUNDARY = [
  { value: 'perfect_e', label: 'Perfect E (metal enclosure)' },
  { value: 'radiation', label: 'Radiation' },
]

// Q3D / Q2D solution orders and capacitance units.
const SOLUTION_ORDERS = ['Normal', 'High', 'Higher', 'Highest'].map((o) => ({ value: o, label: o }))
const CAP_UNITS = ['fF', 'pF'].map((o) => ({ value: o, label: o }))

// The vacuum box's sizes only show while the box is included.
const vacuumBoxOn = (v) => v.include_vacuum_box !== false
// The interpolation settings only show while a sweep interpolates.
const hasInterpolatingSweep = (v) => (v.sweeps || []).some((r) => r.sweep_type === 'Interpolating')

const METALS = [
  { value: 'pec', label: 'Perfect conductor' },
  { value: 'aluminum', label: 'Aluminum' },
  { value: 'niobium', label: 'Niobium' },
  { value: 'tantalum', label: 'Tantalum' },
  { value: 'copper', label: 'Copper' },
]

// HFSS Driven Modal: the most frequency points across all sweeps of a setup together. Each point of an N-port sweep
// stores N^2 complex S-parameters in the results and the Touchstone export, so the cap keeps those files to a size a
// download and the Results page can handle. The backend checks the same cap.
export const MAX_SWEEP_POINTS = 25000

/**
 * Whether the design is a chip stack (flip chip, interposer) loaded as one design.
 *
 * The Model & GDS tab's Chip stack section and the per-chip fields only show for one (backend stack_sim.py). The rows
 * come from designContext's stackChips.
 *
 * @param {object} v The Model & GDS tab's values.
 * @returns {boolean}
 */
export const isStackModel = (v) => (v?.stack_chips || []).length > 1
// The substrates of a chip in a stack: the Design tab's chip materials (backend stack_sim.SUBSTRATE_DEFAULTS).
export const STACK_MATERIALS = [
  { value: 'silicon', label: 'Silicon' },
  { value: 'sapphire', label: 'Sapphire' },
  { value: 'germanium', label: 'Germanium' },
  { value: 'gaas', label: 'GaAs' },
  { value: 'quartz', label: 'Quartz' },
]

// The substrate materials. `aedt` is the material the build creates: cryo_silicon is AEDT's library silicon with
// every property kept except εr and tan δ. `props` are what the material editor shows while locked (null keeps the
// AEDT library value).
export const SUBSTRATES = {
  silicon: {
    label: 'Silicon (cryo_silicon)',
    aedt: 'cryo_silicon',
    base: 'silicon',
    // εr / tan δ for cryogenic silicon; the rest is AEDT 2025.2 library silicon.
    props: { permittivity: 11.45, loss_tangent: 1e-7, conductivity: 0, mass_density: 2330, thermal_conductivity: 148 },
  },
  sapphire: {
    label: 'Sapphire',
    base: 'sapphire',
    props: { permittivity: 10.0, loss_tangent: 1e-8, conductivity: null, mass_density: null, thermal_conductivity: null },
  },
  custom: {
    label: 'Custom',
    props: { permittivity: 11.45, loss_tangent: 0, conductivity: 0, mass_density: null, thermal_conductivity: null },
  },
}

/**
 * Whether the substrate's properties are locked to the material's values.
 *
 * They stay locked until the user presses Edit, and are always editable for Custom.
 *
 * @param {object} v The Model & GDS tab's values.
 * @returns {boolean}
 */
export function substrateLocked(v) {
  return v.substrate_material !== 'custom' && !v.substrate_props_edited
}

/**
 * The chosen substrate material's own value of a property.
 *
 * @param {object} v The Model & GDS tab's values.
 * @param {string} prop A property of SUBSTRATES[...].props.
 * @returns {number|string} The value, or '' when the material leaves it to the AEDT library.
 */
export function substratePreset(v, prop) {
  return (SUBSTRATES[v.substrate_material] || SUBSTRATES.custom).props[prop] ?? ''
}

export const SUBSTRATE_PROPS = [
  { key: 'substrate_permittivity', prop: 'permittivity', label: 'Relative permittivity εr', min: 1 },
  { key: 'substrate_loss_tangent', prop: 'loss_tangent', label: 'Dielectric loss tangent tan δ', min: 0 },
  { key: 'substrate_conductivity', prop: 'conductivity', label: 'Bulk conductivity', unit: 'S/m', min: 0, optional: true },
  { key: 'substrate_mass_density', prop: 'mass_density', label: 'Mass density', unit: 'kg/m³', min: 0, optional: true },
  {
    key: 'substrate_thermal_conductivity',
    prop: 'thermal_conductivity',
    label: 'Thermal conductivity',
    unit: 'W/(m·K)',
    min: 0,
    optional: true,
  },
].map((p) => ({
  ...p,
  type: 'number',
  default: '',
  placeholder: 'AEDT library value',
  locked: substrateLocked,
  lockedValue: (v) => substratePreset(v, p.prop),
}))

// The adaptive-mesh convergence fields shared by every solver.
function adaptiveFields({ maxPasses, minPasses, minConverged, refinement = 30 }) {
  return [
    { key: 'max_passes', label: 'Maximum passes', type: 'number', integer: true, min: 1, max: 100, default: maxPasses },
    { key: 'min_passes', label: 'Minimum passes', type: 'number', integer: true, min: 1, max: 100, default: minPasses },
    {
      key: 'min_converged',
      label: 'Minimum converged passes',
      type: 'number',
      integer: true,
      min: 1,
      max: 100,
      default: minConverged,
    },
    { key: 'percent_refinement', label: 'Refinement per pass', type: 'number', unit: '%', min: 1, max: 100, default: refinement },
  ]
}

// The cross-section line (Q2D, Palace mode analysis): its two end points in mm, in the design's coordinates.
export const XSEC_KEYS = ['xsec_x1', 'xsec_y1', 'xsec_x2', 'xsec_y2']
// Tabs that solve the 2D cross-section along it.
export const XSEC_TABS = ['q2d', 'palace_mode']

export const SIM_TABS = [
  {
    key: 'model',
    label: 'Model & GDS',
    shared: true,
    sections: [
      {
        title: 'AEDT project',
        fields: [
          { key: 'project_name', label: 'Project name', type: 'text', default: ({ scriptStem }) => scriptStem || 'design' },
          {
            key: 'project_dir',
            label: 'Project folder',
            type: 'text',
            optional: true,
            placeholder: 'simulations/ beside the design script',
          },
          { key: 'aedt_version', label: 'AEDT version', type: 'text', optional: true, placeholder: 'Latest installed (e.g. 2025.2)' },
          { key: 'non_graphical', label: 'Run AEDT non-graphical', type: 'checkbox', default: false },
        ],
      },
      {
        title: 'GDS export',
        fields: [
          {
            key: 'gds_file',
            label: 'GDS file',
            type: 'text',
            optional: true,
            placeholder: '<project folder>/<project name>.gds',
          },
          { key: 'top_cell', label: 'Top cell name', type: 'text', default: 'TOP' },
          {
            key: 'ground_as_metal',
            label: 'Write ground plane as metal',
            type: 'checkbox',
            default: true,
            help: 'Positive mask: the ground plane (chip minus cutouts) is written as polygons, so Ansys imports it as a conductor.',
          },
          {
            key: 'junction_layer',
            label: 'Junction GDS layer',
            type: 'number',
            integer: true,
            min: 0,
            max: 65535,
            default: 11,
            help: 'Junction shapes go on their own layer so lumped RLC boundaries can be assigned after import.',
          },
        ],
      },
      {
        title: 'Chip stack',
        wide: true,
        when: isStackModel,
        fields: [
          {
            key: 'stack_chips',
            label: 'Chips',
            type: 'table',
            rowsFrom: 'stackChips',
            help: 'The chips of the stack, bottom first, as designed in the Design tab (change their thickness, gap, offset and which way they face there - every height below follows). Substrate: each chip\'s material; a chip of the material chosen in the Substrate section takes its permittivity and loss tangent, the others their material\'s own.',
            columns: [
              { key: 'label', label: 'Chip', type: 'readonly' },
              { key: 'faces', label: 'Faces', type: 'readonly' },
              { key: 'thickness', label: 'Thickness (µm)', type: 'readonly' },
              { key: 'face_z', label: 'Patterned face at z (µm)', type: 'readonly' },
              { key: 'material', label: 'Substrate', type: 'select', options: STACK_MATERIALS, default: 'silicon', fromDesign: true },
            ],
          },
          {
            key: 'stack_gap_fill',
            label: 'Between the chips',
            type: 'select',
            options: [
              { value: 'vacuum', label: 'Vacuum' },
              { value: 'dielectric', label: 'Dielectric fill (underfill)' },
            ],
            default: 'vacuum',
            help: 'What fills the gap where two neighboring chips overlap, from the top of the lower chip to the bottom of the upper one. The metal and the bumps stay metal.',
          },
          {
            key: 'stack_gap_permittivity',
            when: (v) => v.stack_gap_fill === 'dielectric',
            label: 'Fill permittivity εr',
            type: 'number',
            min: 1,
            default: 3,
          },
          {
            key: 'stack_gap_loss_tangent',
            when: (v) => v.stack_gap_fill === 'dielectric',
            label: 'Fill loss tangent tan δ',
            type: 'number',
            min: 0,
            default: 0,
          },
          {
            key: 'bump_model',
            label: 'Include bumps',
            type: 'select',
            options: [
              { value: 'conductor', label: 'Metal posts joining the chips' },
              { value: 'none', label: 'Left out (nothing joins the chips)' },
            ],
            default: 'conductor',
            help: 'Each bump of the Design tab as a post from the metal of the chip below to the metal of the chip above, joined to what it touches (a bump on ground is ground). Hardstops are spacers: left out of the model. Set apart from the underbumps: bumps can go in without them.',
          },
          {
            key: 'bump_material',
            when: (v) => v.bump_model !== 'none',
            label: 'Bump metal',
            type: 'select',
            options: METALS,
            default: 'pec',
            help: 'Indium is superconducting at the chip\'s temperature: a perfect conductor is the usual choice.',
          },
          {
            key: 'stack_underbumps',
            label: 'Include underbumps (UBM)',
            type: 'checkbox',
            default: false,
            help: 'Adds the bumps\' underbump metal (UBM: the under-bump layer of the IndiumBump component file, or a merged group\'s rectangle) to the geometry: a film of the UBM thickness below on the metal of the chip each bump stands on, of that metal\'s material, on a layer of its own past every chip\'s, part of the conductor under it; the bumps then start on it. Their small squares make the mesh much finer. Set apart from the bumps: leave this off to simulate the bumps alone.',
          },
          {
            key: 'stack_ubm_thickness',
            when: (v) => Boolean(v.stack_underbumps),
            label: 'UBM thickness',
            type: 'number',
            unit: 'nm',
            min: 0.001,
            default: '',
            placeholder: 'set',
            help: 'The thickness of the underbump metal film on the chip\'s metal (nm): your process\'s, there is none built in. Needed while Include underbumps is on.',
          },
        ],
      },
      {
        title: 'Substrate',
        fields: [
          {
            key: 'substrate_material',
            label: 'Material',
            type: 'select',
            options: Object.entries(SUBSTRATES).map(([value, s]) => ({ value, label: s.label })),
            default: ({ chip }) => (chip?.material && SUBSTRATES[chip.material] ? chip.material : 'silicon'),
            fromDesign: true,
          },
          {
            key: 'substrate_props_edited',
            label: 'Material properties',
            type: 'lockToggle',
            default: false,
            lockedWhen: substrateLocked,
            help: 'Locked to the chosen material. Press Edit to change a value; Reset goes back to the material defaults. Blank = keep the AEDT library value.',
          },
          ...SUBSTRATE_PROPS,
          {
            key: 'substrate_thickness',
            when: (v) => !isStackModel(v), // a stack: every chip has its own (Chip stack section)
            label: 'Thickness',
            type: 'number',
            unit: 'µm',
            min: 0.001,
            // The Design tab's chip thickness; deliberately not the Qiskit Metal chip's size_z (750 µm unless set). The app
            // has no thickness of its own: without one from the design the field is empty, and Build / Mesh / Export refuse.
            default: ({ chip }) => (chip?.design_thickness_mm > 0 ? Math.round(chip.design_thickness_mm * 1e6) / 1e3 : ''),
            fromDesign: true,
            help: 'From the Design tab (the chip\'s thickness) until changed here; a value changed here is kept. Without one from the design it is empty: type your substrate\'s thickness (the app has none of its own).',
          },
        ],
      },
      {
        title: 'Vacuum box',
        fields: [
          {
            key: 'include_vacuum_box',
            label: 'Include vacuum box',
            type: 'checkbox',
            default: true,
            help: 'The vacuum around the chip. Off: the design is the substrate and the metal only - the radiation boundary, the grounded box wall and wave ports need the box, and Palace always needs it.',
          },
          {
            key: 'vacuum_above',
            when: vacuumBoxOn,
            label: 'Above chip top surface',
            type: 'number',
            unit: 'µm',
            min: 0,
            help: 'Vacuum height above the top surface of the chip (z = 0, where the metal is). For a chip stack: above the top of the stack. Default 1000 µm.',
            default: 1000,
          },
          {
            key: 'vacuum_below',
            when: vacuumBoxOn,
            label: 'Below substrate bottom',
            type: 'number',
            unit: 'µm',
            min: 0,
            help: 'Vacuum depth below the bottom surface of the substrate. For a chip stack: below the bottom chip. Default 1000 µm.',
            default: 1000,
          },
          {
            key: 'margin_x',
            when: vacuumBoxOn,
            label: 'Margin in x',
            type: 'number',
            unit: 'µm',
            min: 0,
            default: 0,
            help: 'Extra vacuum beyond the chip edge in x - added on both the left and the right.',
          },
          {
            key: 'margin_y',
            when: vacuumBoxOn,
            label: 'Margin in y',
            type: 'number',
            unit: 'µm',
            min: 0,
            default: 0,
            help: 'Extra vacuum beyond the chip edge in y - added on both the top and the bottom.',
          },
        ],
      },
      {
        title: 'Layer stack',
        wide: true,
        fields: [
          {
            key: 'layers',
            label: 'GDS layers',
            type: 'table',
            rowsFrom: 'layers',
            help: 'How each GDS layer is imported. Elevation: where the layer starts in z, in µm above the top of the substrate - 0 sits the metal on the substrate (a single metal layer); a raised layer, e.g. an airbridge or a second metal on a dielectric, starts higher. A 3D solid runs from its elevation up by its thickness; a 2D sheet lies flat at its elevation. Picking 2D sheet sets the thickness to 0 (a sheet needs none); 3D solid then empties it for you to type the metal thickness (the app has none of its own); a thickness of 0 makes the layer a 2D sheet, whatever Model as says.',
            columns: [
              // a stack: the chip the layer is on (and which way its metal faces); no column for a single chip
              { key: 'chip', label: 'Chip', type: 'readonly', hideWhenEmpty: true },
              { key: 'layer', label: 'Layer', type: 'readonly' },
              { key: 'include', label: 'Import', type: 'checkbox', default: true },
              { key: 'name', label: 'Name', type: 'text', default: ({ row }) => `metal_L${row.layer}` },
              {
                key: 'model',
                label: 'Model as',
                type: 'select',
                options: [
                  { value: 'solid', label: '3D solid' },
                  { value: 'sheet', label: '2D sheet' },
                ],
                default: 'solid',
                // a sheet has no thickness; a solid made from one is empty again, for the user's thickness
                onSet: (row, v) => (v === 'sheet' ? { thickness: 0 } : row.thickness !== '' && Number(row.thickness) === 0 ? { thickness: '' } : {}),
              },
              {
                key: 'elevation',
                label: 'Elevation',
                type: 'number',
                unit: 'µm',
                default: 0,
                help: 'Where the layer starts in z, above the top of the substrate: 0 = on the substrate. On a chip of a stack: above that chip\'s patterned face, towards the gap - a face-down chip\'s metal hangs below its face; the chip\'s own height comes from the stack.',
              },
              // Solid: the metal's height above its elevation (0: a 2D sheet) - the user's, required (no built-in one).
              // Sheet: none needed; only used as Q3D's thin-conductor thickness when given.
              {
                key: 'thickness',
                label: 'Thickness',
                type: 'number',
                unit: 'nm',
                min: 0,
                default: '',
                optional: (row) => row.model === 'sheet',
                // 0 is a 2D sheet: Model as follows
                onSet: (row, v) => (v !== '' && Number(v) === 0 ? { model: 'sheet' } : {}),
              },
              { key: 'material', label: 'Material', type: 'select', options: METALS, default: 'pec' },
            ],
          },
        ],
      },
      {
        title: 'Josephson junctions',
        wide: true,
        // Drawn on the Simulate page (junction geometry + these values).
        custom: 'junctions',
        fields: [
          {
            key: 'junctions',
            label: 'Junctions',
            type: 'table',
            rowsFrom: 'junctions',
            empty: 'No junctions drawn. Draw them with the Junction tool (J) - the junction shapes from Qiskit Metal (rect_jj) are not simulated.',
            help: 'Each drawn junction is a lumped RLC (eigenmode) or lumped port (driven modal) across its gap. A symmetric SQUID has one row (the value of each of its junctions), an asymmetric one a row per junction. Values take Ansys units, e.g. 10nH, 2fF. An empty Lj or Rj is no inductor or resistor (e.g. a plain 50 ohm termination: Rj only).',
            columns: [
              { key: 'label', label: 'Junction', type: 'readonly' },
              { key: 'lj', label: 'Lj', type: 'text', quantity: true, optional: true, default: '10nH' },
              { key: 'cj', label: 'Cj', type: 'text', quantity: true, default: '0fF' },
              { key: 'rj', label: 'Rj', type: 'text', quantity: true, optional: true, default: '' },
            ],
          },
        ],
      },
      {
        // The cross-section line of Q2D and Palace mode analysis, in mm and design coordinates. It is drawn in the
        // viewer and edited in those two tabs (their 'xsection' sections), and stored here because both read it. It is
        // never shown as plain fields.
        title: 'Cross-section line',
        when: () => false,
        fields: XSEC_KEYS.map((key) => ({ key, label: key, type: 'number', unit: 'mm', optional: true, default: '' })),
      },
    ],
  },
  {
    key: 'maxwell',
    label: 'Maxwell 3D',
    sections: [
      {
        title: 'Design',
        fields: [
          { key: 'design_name', label: 'Design name', type: 'text', default: 'Maxwell3D' },
          {
            key: 'solution_type',
            label: 'Solution type',
            type: 'select',
            options: [
              { value: 'Magnetostatic', label: 'Magnetostatic' },
              { value: 'Electrostatic', label: 'Electrostatic' },
              { value: 'EddyCurrent', label: 'Eddy current' },
              { value: 'Transient', label: 'Transient' },
              { value: 'ElectroDCConduction', label: 'DC conduction' },
            ],
            default: 'Magnetostatic',
          },
        ],
      },
      {
        title: 'Adaptive setup',
        setup: true,
        when: (v) => v.solution_type !== 'Transient',
        fields: [
          { key: 'setup_name', label: 'Setup name', type: 'text', default: 'Setup1' },
          ...adaptiveFields({ maxPasses: 10, minPasses: 2, minConverged: 1 }),
          { key: 'percent_error', label: 'Percent error', type: 'number', unit: '%', min: 0, default: 1 },
          {
            key: 'frequency',
            label: 'Adaptive frequency',
            type: 'number',
            unit: 'GHz',
            min: 0,
            default: 5,
            when: (v) => v.solution_type === 'EddyCurrent',
          },
          {
            key: 'nonlinear_residual',
            label: 'Nonlinear residual',
            type: 'number',
            min: 0,
            default: 0.001,
            when: (v) => v.solution_type === 'Magnetostatic',
          },
        ],
      },
      {
        title: 'Transient setup',
        setup: true,
        when: (v) => v.solution_type === 'Transient',
        fields: [
          { key: 'setup_name', label: 'Setup name', type: 'text', default: 'Setup1' },
          { key: 'stop_time', label: 'Stop time', type: 'number', unit: 'ns', min: 0, default: 10 },
          { key: 'time_step', label: 'Time step', type: 'number', unit: 'ps', min: 0, default: 10 },
        ],
      },
      {
        title: 'Excitations',
        wide: true,
        fields: [
          {
            key: 'excitations',
            label: 'Excitations',
            type: 'table',
            addLabel: 'Add excitation',
            empty: 'No excitations yet.',
            help: 'Target is an imported object name (a layer name from the Model tab, or an object after import).',
            columns: [
              { key: 'name', label: 'Name', type: 'text', default: ({ index }) => `Exc${index + 1}` },
              {
                key: 'kind',
                label: 'Type',
                type: 'select',
                options: [
                  { value: 'current', label: 'Current' },
                  { value: 'voltage', label: 'Voltage' },
                ],
                default: 'current',
              },
              { key: 'target', label: 'Target object', type: 'text', default: '' },
              { key: 'value', label: 'Value', type: 'text', quantity: true, default: '1mA' },
            ],
          },
        ],
      },
    ],
  },
  {
    key: 'q3d',
    label: 'Q3D',
    sections: [
      {
        title: 'Design',
        fields: [
          { key: 'design_name', label: 'Design name', type: 'text', default: 'Q3D' },
          {
            key: 'ground_plane_net',
            label: 'Ground plane is a',
            type: 'select',
            options: [
              { value: 'ground', label: 'Ground net' },
              { value: 'signal', label: 'Signal net' },
            ],
            default: 'signal',
            help:
              'Ground net: the plane is the reference, and the matrix is the capacitance of the other conductors to it. Signal net: the plane is a conductor like the others (net "ground_plane"), so the matrix has a row for it and the conductors are referenced to infinity - or to the grounded box wall, if that is on.',
          },
          {
            key: 'box_wall',
            label: 'Grounded PEC wall around the vacuum box',
            type: 'checkbox',
            default: false,
            help:
              'Off: just the vacuum box (Q3D references everything to infinity). On: the box is wrapped in a thin PEC shell in the ground net, like a sample holder.',
          },
        ],
      },
      {
        title: 'Source voltages',
        wide: true,
        fields: [
          {
            key: 'source_voltages',
            label: 'Source voltages',
            type: 'table',
            addLabel: 'Add net voltage',
            empty: 'No source voltages: every net keeps the AEDT default (1 V).',
            help:
              'The voltage on a signal net, for field plots, E-field / SmoothQ exports and probes (the capacitance matrix does not depend on it). After the solve the charge on each net, Q = C·V, is listed with the matrix. Net names are the ones listed under the build result (e.g. a component name, or ground_plane); a net not listed keeps the AEDT default. A ground net cannot be a source.',
            columns: [
              { key: 'net', label: 'Net', type: 'text', default: '' },
              { key: 'value', label: 'Voltage', type: 'text', quantity: true, default: '1V' },
            ],
          },
        ],
      },
      {
        title: 'Adaptive setup',
        setup: true,
        fields: [
          { key: 'setup_name', label: 'Setup name', type: 'text', default: 'Setup1' },
          { key: 'adaptive_freq', label: 'Adaptive frequency', type: 'number', unit: 'GHz', min: 0, default: 5 },
          // Q3D's own adaptive defaults: 10 passes, 1 converged pass, 1 % error.
          ...adaptiveFields({ maxPasses: 10, minPasses: 1, minConverged: 1 }),
          {
            key: 'percent_error',
            label: 'Percent error',
            type: 'number',
            unit: '%',
            min: 0,
            default: 1,
            help: 'Q3D convergence target. After solving, every off-diagonal capacitance is also checked against it.',
          },
        ],
      },
      {
        title: 'Solver',
        setup: true,
        fields: [
          {
            key: 'solution_order',
            label: 'Solution order',
            type: 'select',
            options: SOLUTION_ORDERS,
            default: 'Higher',
          },
          { key: 'auto_increase_order', label: 'Auto-increase solution order', type: 'checkbox', default: true },
          { key: 'solve_cg', label: 'Solve capacitance (CG)', type: 'checkbox', default: true },
          { key: 'solve_ac_rl', label: 'Solve AC RL', type: 'checkbox', default: false },
          { key: 'solve_dc_rl', label: 'Solve DC RL', type: 'checkbox', default: false },
        ],
      },
      {
        title: 'Nets & results',
        fields: [
          {
            key: 'auto_nets',
            label: 'Auto-identify nets',
            type: 'checkbox',
            default: true,
            help: 'Each connected metal body that is not ground becomes a signal net, named after its components.',
          },
          {
            key: 'ground_net',
            label: 'Ground net',
            type: 'text',
            optional: true,
            placeholder: 'Ground-plane metal',
            help: 'Leave blank to ground every body that contains ground-plane metal. Or name an AEDT object or layer to ground instead.',
          },
          {
            key: 'cap_units',
            label: 'Capacitance units',
            type: 'select',
            options: CAP_UNITS,
            default: 'fF',
          },
          { key: 'export_matrix', label: 'Export capacitance matrix', type: 'checkbox', default: true },
          {
            key: 'save_fields',
            label: 'Save fields',
            type: 'checkbox',
            default: true,
            help: 'Keep the charge and potential fields of the final pass, for field plots in AEDT (larger results).',
          },
        ],
      },
    ],
  },
  {
    key: 'q2d',
    label: 'Q2D',
    sections: [
      {
        title: 'Design',
        fields: [
          { key: 'design_name', label: 'Design name', type: 'text', default: 'Q2D' },
          {
            key: 'side_margin',
            label: 'Extra width beyond the line ends',
            type: 'number',
            unit: 'µm',
            min: 0,
            default: 0,
            help: 'Substrate and vacuum added beyond both ends of the cross-section line. 0: the section is exactly as wide as the line.',
          },
          {
            key: 'sheet_thickness',
            label: 'Thickness of 2D sheet layers',
            type: 'number',
            unit: 'µm',
            min: 0.001,
            default: 0.1,
            help: 'A 2D cross-section has no sheets: a layer modeled as a 2D sheet (or 0 nm thick) is drawn this thick. Solid layers use their own thickness.',
          },
        ],
      },
      {
        title: 'Cross-section',
        component: 'xsection',
        fields: [],
      },
      {
        title: 'Adaptive setup',
        setup: true,
        fields: [
          { key: 'setup_name', label: 'Setup name', type: 'text', default: 'Setup1' },
          { key: 'adaptive_freq', label: 'Adaptive frequency', type: 'number', unit: 'GHz', min: 0, default: 5, help: 'Used for the inductance (RL) solve; the capacitance (CG) solve is static.' },
          ...adaptiveFields({ maxPasses: 10, minPasses: 1, minConverged: 1 }),
          {
            key: 'percent_error',
            label: 'Percent error',
            type: 'number',
            unit: '%',
            min: 0,
            default: 0.5,
            help: 'Convergence target of the adaptive mesh refinement.',
          },
        ],
      },
      {
        title: 'Solver',
        setup: true,
        fields: [
          {
            key: 'solution_order',
            label: 'Solution order',
            type: 'select',
            options: SOLUTION_ORDERS,
            default: 'High',
          },
          { key: 'auto_increase_order', label: 'Auto-increase solution order', type: 'checkbox', default: true },
          { key: 'solve_cg', label: 'Solve capacitance (CG)', type: 'checkbox', default: true },
          { key: 'solve_rl', label: 'Solve inductance (RL)', type: 'checkbox', default: false },
          {
            key: 'solve_inside',
            label: 'Solve inside the conductors',
            type: 'checkbox',
            default: false,
            help: 'Off: the conductors are solved on their boundary (right for perfect conductors). On: the field inside finite-conductivity metal is solved too.',
          },
        ],
      },
      {
        title: 'Results',
        fields: [
          {
            key: 'cap_units',
            label: 'Capacitance units',
            type: 'select',
            options: CAP_UNITS,
            default: 'fF',
          },
          { key: 'export_matrix', label: 'Export capacitance matrix', type: 'checkbox', default: true },
          {
            key: 'save_fields',
            label: 'Save fields',
            type: 'checkbox',
            default: true,
            help: 'Keep the charge and potential fields of the final pass, for field plots in AEDT (larger results).',
          },
        ],
      },
    ],
  },
  {
    key: 'eigenmode',
    label: 'HFSS Eigenmode',
    sections: [
      {
        title: 'Design',
        fields: [
          { key: 'design_name', label: 'Design name', type: 'text', default: 'HFSS_Eigenmode' },
          { key: 'box_boundary', label: 'Box boundary', type: 'select', options: BOX_BOUNDARY, default: 'perfect_e' },
        ],
      },
      {
        title: 'Eigenmode setup',
        setup: true,
        fields: [
          { key: 'setup_name', label: 'Setup name', type: 'text', default: 'Setup1' },
          { key: 'min_freq', label: 'Minimum frequency', type: 'number', unit: 'GHz', min: 0, default: 2 },
          { key: 'n_modes', label: 'Number of modes', type: 'number', integer: true, min: 1, max: 20, default: 4 },
          // HFSS's own eigenmode adaptive defaults: 3 passes, 1 converged pass, 10 % frequency change.
          ...adaptiveFields({ maxPasses: 3, minPasses: 1, minConverged: 1 }),
          { key: 'max_delta_freq', label: 'Maximum Δ frequency', type: 'number', unit: '%', min: 0, default: 10 },
          { key: 'basis_order', label: 'Basis order', type: 'select', options: BASIS_ORDER, default: '-1' },
          { key: 'converge_real_freq', label: 'Converge on real frequency only', type: 'checkbox', default: false },
        ],
      },
      {
        title: 'Mesh',
        fields: [
          { key: 'mesh_metal', label: 'Max element length, metal', type: 'number', unit: 'µm', min: 0, optional: true, default: '' },
          {
            key: 'mesh_substrate',
            label: 'Max element length, substrate',
            type: 'number',
            unit: 'µm',
            min: 0,
            optional: true,
            default: '',
          },
        ],
      },
      {
        title: 'Energy participation (pyEPR)',
        fields: [
          { key: 'run_epr', label: 'Run EPR analysis after solve', type: 'checkbox', default: true },
          {
            key: 'cos_trunc',
            label: 'Cosine truncation',
            type: 'number',
            integer: true,
            min: 2,
            default: 8,
            when: (v) => v.run_epr,
          },
          {
            key: 'fock_trunc',
            label: 'Fock truncation',
            type: 'number',
            integer: true,
            min: 2,
            default: 7,
            when: (v) => v.run_epr,
          },
        ],
      },
    ],
  },
  {
    key: 'drivenmodal',
    label: 'HFSS Driven Modal',
    sections: [
      {
        title: 'Design',
        fields: [
          { key: 'design_name', label: 'Design name', type: 'text', default: 'HFSS_DrivenModal' },
          { key: 'box_boundary', label: 'Box boundary', type: 'select', options: BOX_BOUNDARY, default: 'perfect_e' },
          {
            key: 'junction_mode',
            label: 'Junctions as (default)',
            type: 'select',
            options: [
              { value: 'port', label: 'Lumped ports' },
              { value: 'rlc', label: 'Lumped RLC (Lj/Cj from Model tab)' },
            ],
            default: 'port',
            help: 'The default for every junction; a junction can override it (As column of the Josephson junctions table in the Model tab). Lumped ports: each junction is a port whose impedance is its Lj || Cj || Rj (Model tab) at the frequency set below - a complex value such as 10 + j300 ohm, not 50 ohm. Pure Lj gives a purely reactive port (j w Lj).',
          },
          {
            key: 'junction_freq',
            label: 'Junction port impedance at',
            type: 'number',
            unit: 'GHz',
            min: 0,
            optional: true,
            placeholder: 'Blank = the solution frequency',
            help: 'The frequency at which a junction port\'s impedance (j w Lj || Cj || Rj) is evaluated - set it to the frequency the chip works at (e.g. the qubit frequency, or the middle of your sweep). Blank uses the Solution frequency below, which is only the adaptive-mesh frequency and is often set higher: an inductor\'s impedance grows with frequency, so that would give the port too large an impedance. Junctions set to Lumped RLC are not affected.',
          },
        ],
      },
      {
        title: 'Driven setup',
        setup: true,
        fields: [
          { key: 'setup_name', label: 'Setup name', type: 'text', default: 'Setup1' },
          { key: 'solution_freq', label: 'Solution frequency', type: 'number', unit: 'GHz', min: 0, default: 10 },
          // HFSS's own driven adaptive defaults: maximum delta S 0.02, 6 passes, 1 converged pass.
          { key: 'max_delta_s', label: 'Maximum Δ S', type: 'number', min: 0, default: 0.02 },
          ...adaptiveFields({ maxPasses: 6, minPasses: 1, minConverged: 1 }),
          { key: 'basis_order', label: 'Basis order', type: 'select', options: BASIS_ORDER, default: '-1' },
        ],
      },
      {
        title: 'Frequency sweeps',
        wide: true,
        setup: true,
        fields: [
          {
            key: 'sweeps',
            label: 'Sweeps',
            type: 'table',
            addLabel: 'Add sweep',
            // One sweep to start with.
            defaultRows: [{}],
            empty: 'No sweeps: this setup solves at the solution frequency only.',
            summary: (rows) => {
              const n = rows.reduce((sum, r) => sum + (Number(r.points) || 0), 0)
              return `${n.toLocaleString('en-US')} of ${MAX_SWEEP_POINTS.toLocaleString('en-US')} points used`
            },
            help: `The sweeps of this setup (none, one or several): each is its own HFSS sweep (and Touchstone file). At most ${MAX_SWEEP_POINTS.toLocaleString('en-US')} points in total across the sweeps of a setup.`,
            columns: [
              { key: 'name', label: 'Name', type: 'text', default: ({ index }) => `Sweep${index + 1}` },
              {
                key: 'sweep_type',
                label: 'Type',
                type: 'select',
                options: ['Interpolating', 'Fast', 'Discrete'].map((o) => ({ value: o, label: o })),
                default: 'Interpolating',
              },
              { key: 'start', label: 'Start', type: 'number', unit: 'GHz', min: 0, default: 4 },
              { key: 'stop', label: 'Stop', type: 'number', unit: 'GHz', min: 0, default: 8 },
              { key: 'points', label: 'Points', type: 'number', integer: true, min: 2, default: 401 },
              {
                key: 'save_fields',
                label: 'Save fields',
                type: 'checkbox',
                default: false,
                when: (row) => row.sweep_type !== 'Interpolating',
              },
            ],
          },
          // Shared by every interpolating sweep. The defaults are HFSS's own (0.5 %, 250 solutions).
          {
            key: 'interp_tol',
            label: 'Interpolation tolerance',
            type: 'number',
            unit: '%',
            min: 0,
            default: 0.5,
            when: hasInterpolatingSweep,
          },
          {
            key: 'interp_max_solutions',
            label: 'Max solutions',
            type: 'number',
            integer: true,
            min: 1,
            default: 250,
            when: hasInterpolatingSweep,
          },
        ],
      },
      {
        title: 'Ports',
        wide: true,
        fields: [
          {
            key: 'ports',
            label: 'Lumped ports by coordinates',
            type: 'table',
            addLabel: 'Add port',
            addFromPins: true,
            empty: 'None. Draw ports in the viewer with the Port tool (P) - listed below - or add one here by coordinates.',
            help:
              'Each port is a lumped-port sheet drawn after the GDS import, spanning the gap from the trace end to ground. Position is the trace end, in design coordinates. Ports drawn with the Port tool in the viewer are listed below and built too.',
            columns: [
              { key: 'name', label: 'Name', type: 'text', default: ({ index }) => `Port${index + 1}` },
              { key: 'x', label: 'x', type: 'number', unit: 'mm', default: 0 },
              { key: 'y', label: 'y', type: 'number', unit: 'mm', default: 0 },
              {
                key: 'direction',
                label: 'Faces',
                type: 'select',
                options: ['+x', '-x', '+y', '-y'].map((o) => ({ value: o, label: o })),
                default: '+x',
              },
              { key: 'width', label: 'Trace width', type: 'number', unit: 'µm', min: 0, default: 10 },
              { key: 'gap', label: 'Gap', type: 'number', unit: 'µm', min: 0, default: 6 },
              { key: 'impedance', label: 'Impedance', type: 'number', unit: 'Ω', min: 0, default: 50 },
            ],
          },
        ],
      },
    ],
  },
]

// HFSS Driven Terminal: the Driven Modal settings (same model, setup, sweeps and ports) in a Terminal design.
// Each port is a terminal that refers to a conductor instead of following an integration line, and the
// S-parameters are per terminal (voltages and currents on the conductors) rather than per waveguide mode.
function drivenTerminalTab(modal) {
  const sections = modal.sections.map((sec) => {
    if (sec.title === 'Driven setup') {
      // HFSS's "Solve Ports Only", per setup. As in AEDT, a ports-only setup has no adaptive passes to set.
      const adaptive = new Set(['max_delta_s', 'max_passes', 'min_passes', 'min_converged', 'percent_refinement'])
      const fields = sec.fields.map((f) =>
        adaptive.has(f.key) ? { ...f, when: (v) => !v.ports_only && (!f.when || f.when(v)) } : f)
      fields.splice(1, 0, {
        key: 'ports_only',
        label: 'Solve ports only',
        type: 'checkbox',
        default: false,
        help: "HFSS's Solve Ports Only: this setup solves the 2D port problems only (each port's characteristic impedance and propagation constant, Zo and gamma), not the 3D model - quick, for checking a port before the full solve. Ticking it names the setup PortsOnly and takes its sweeps out of the build (it has no S-parameters, so no Touchstone file either); the port results are in AEDT (Results > Port Zo / Gamma). Needs a wave port.",
      })
      return { ...sec, fields }
    }
    // A ports-only setup has no sweeps.
    if (sec.title === 'Frequency sweeps') return { ...sec, when: (v) => !v.ports_only }
    if (sec.title !== 'Design') return sec
    const fields = sec.fields.map((f) => (f.key === 'design_name' ? { ...f, default: 'HFSS_DrivenTerminal' } : f))
    fields.splice(2, 0, {
      key: 'port_reference',
      label: 'Port reference conductor',
      type: 'select',
      options: [
        { value: 'line_end', label: 'Metal at the end of the port line' },
        { value: 'ground', label: 'Ground metal' },
      ],
      default: 'line_end',
      help: 'What each terminal port (and junction port) is measured against. Metal at the end of the port line: the conductor its line ends on - the ground across the gap for a port drawn from a trace end, the other pad for a junction between two pads (ground when there is no metal there). Ground metal: always the ground. A wave port refers to the ground its face cuts either way.',
    })
    return { ...sec, fields }
  })
  return { ...modal, key: 'driventerminal', label: 'HFSS Driven Terminal', sections }
}
SIM_TABS.push(drivenTerminalTab(SIM_TABS.find((t) => t.key === 'drivenmodal')))

export const SIM_TAB_KEYS = SIM_TABS.map((t) => t.key)

// Palace (AWS) has its own simulation types. They are not the Ansys ones renamed: each solves something different
// and is set up differently. Only the Model & GDS tab is shared. Tab keys are palace_<type>, and the backend reads the
// settings of the chosen one (services/palace/manifest.py). Palace runs on this computer (Run here) or on the HPC.
//
// `runnable` marks what the backend can run today, here or on the cluster: electrostatic, eigenmode, driven and mode
// analysis. The other types keep their settings but cannot be submitted yet.
//
// Palace takes a mesh file as its input: the Mesh page's initial mesh, which has its own settings tab (MESH_TAB below).
const palaceMesh = {
  title: 'Mesh',
  fields: [
    {
      key: 'use_local_mesh',
      label: 'Send the mesh made on the Mesh page',
      type: 'checkbox',
      default: true,
      help: 'Palace takes a mesh file as its input: the initial mesh made on the Mesh page (its own settings: element sizes, wavelength limit, fine-mesh rules). While the design and the mesh settings are unchanged the bundle carries that mesh and the cluster job uses it as it is. Off, or without a current mesh: the job meshes the design itself on the cluster, with the same mesher and the same Mesh page settings.',
    },
  ],
}

function palaceSolver({ amr = 3, tolerance = 1e-10 } = {}) {
  return {
    title: 'Solver (Palace)',
    fields: [
      { key: 'order', label: 'Finite-element order', type: 'number', integer: true, min: 1, max: 4, default: 2 },
      {
        key: 'amr_iterations',
        label: 'Adaptive mesh refinement passes',
        type: 'number',
        integer: true,
        min: 0,
        max: 20,
        default: amr,
        help: '0 = no refinement. Each pass refines the mesh where the error estimate is largest.',
      },
      { key: 'amr_tolerance', label: 'Refinement tolerance', type: 'number', min: 0, default: 1e-3 },
      { key: 'linear_tolerance', label: 'Linear solver tolerance', type: 'number', min: 0, default: tolerance },
    ],
  }
}

// The faces of the model's box, which is the vacuum box: the chip plus the margins and the vacuum above and below.
// Each face is a perfect conductor (a closed metal box), a perfect magnetic conductor (a symmetry plane) or absorbing
// (open space, where radiation leaves). A wave port's own rectangle on a face is the port whatever the face is.
const BOX_FACES = [
  ['xmin', 'x min (left)'],
  ['xmax', 'x max (right)'],
  ['ymin', 'y min (front)'],
  ['ymax', 'y max (back)'],
  ['zmin', 'z min (below)'],
  ['zmax', 'z max (above)'],
]
function palaceBoundaries(kind) {
  return {
    title: 'Box boundaries',
    fields: BOX_FACES.map(([side, label]) => ({
      key: `boundary_${side}`,
      label,
      type: 'select',
      options: [
        { value: 'pec', label: 'PEC (metal wall)' },
        { value: 'pmc', label: 'PMC (symmetry plane)' },
        { value: 'absorbing', label: 'Absorbing (open)' },
      ],
      default: kind,
      help: 'PEC: a closed metal box. PMC: a magnetic wall (a symmetry plane). Absorbing: open space - fields leave, so radiation shows as loss (lower Q, S-parameters of an open chip). Driven uses a second-order absorbing condition, eigenmode a first-order one.',
    })),
  }
}

export const PALACE_TABS = [
  {
    key: 'palace_electrostatic',
    label: 'Electrostatic',
    about: 'Capacitance (Maxwell) matrix of the conductors.',
    runnable: true,
    sections: [
      {
        title: 'Conductors',
        fields: [
          {
            key: 'about_nets',
            label: 'Terminals',
            type: 'computed',
            compute: () => 'every signal body; ground plane and outer wall at 0 V',
            help: 'Each connected metal body that is not ground becomes a numbered Palace terminal named after its components. The result is the signal nets capacitance matrix, ground excluded - what the LOM page takes.',
          },
        ],
      },
      palaceMesh,
      palaceSolver(),
    ],
  },
  {
    key: 'palace_magnetostatic',
    label: 'Magnetostatic',
    about: 'Inductance matrix from surface current sources.',
    sections: [
      {
        title: 'Sources',
        fields: [
          {
            key: 'about_sources',
            label: 'Current sources',
            type: 'computed',
            compute: () => 'one per signal body',
            help: 'Each signal body carries a unit surface current in turn; Palace assembles the inductance matrix.',
          },
        ],
      },
      palaceMesh,
      palaceSolver(),
    ],
  },
  {
    key: 'palace_eigenmode',
    label: 'Eigenmode',
    about: 'Modes, quality factors and energy participation ratios.',
    runnable: true,
    sections: [
      {
        title: 'Eigenmode problem',
        fields: [
          { key: 'target_ghz', label: 'Find modes near', type: 'number', unit: 'GHz', min: 0, default: 5 },
          { key: 'n_modes', label: 'Number of modes', type: 'number', integer: true, min: 1, max: 100, default: 4 },
          { key: 'eigen_tolerance', label: 'Eigensolver tolerance', type: 'number', min: 0, default: 1e-6 },
          {
            key: 'eigen_solver',
            label: 'Eigensolver',
            type: 'select',
            options: [
              { value: 'Default', label: 'Default' },
              { value: 'SLEPc', label: 'SLEPc' },
              { value: 'ARPACK', label: 'ARPACK' },
            ],
            default: 'Default',
          },
          {
            key: 'save_modes',
            label: 'Modes whose fields are saved',
            type: 'number',
            integer: true,
            min: 0,
            max: 100,
            default: 0,
          },
          {
            key: 'about_ports_eig',
            label: 'Ports and junctions',
            type: 'computed',
            compute: () => 'lumped ports are loads; junctions are Lj ∥ Cj',
            help: 'Every conductor is a perfect conductor. A lumped port is its impedance (a load: its share of each mode\'s loss is in Q); a wave port is a matched boundary. Each junction drawn on the Model & GDS tab is a lumped Lj ∥ Cj (∥ Rj) with the values of its row there; Palace reports the share of each mode\'s inductive energy in it (its energy participation).',
          },
          {
            key: 'epr',
            label: 'Anharmonicities and cross-Kerr (EPR)',
            type: 'checkbox',
            default: true,
            help: 'From each junction\'s energy participation p, first-order energy-participation quantization (Minev et al. 2021): φ² = p·hf/(2E_J), α = -Σ E_J φ⁴/2, χ = -Σ E_J φ_m² φ_n² - the anharmonicity of every mode and the cross-Kerr between them, in results.json. Off: only the frequencies, Q and participations.',
          },
        ],
      },
      palaceBoundaries('pec'),
      palaceMesh,
      palaceSolver({ amr: 0, tolerance: 1e-8 }),
    ],
  },
  {
    key: 'palace_driven',
    label: 'Driven',
    about: 'Frequency-domain S-parameters from lumped or wave ports.',
    runnable: true,
    sections: [
      {
        title: 'Frequency sweep',
        fields: [
          { key: 'min_ghz', label: 'Start', type: 'number', unit: 'GHz', min: 0, default: 4 },
          { key: 'max_ghz', label: 'Stop', type: 'number', unit: 'GHz', min: 0, default: 8 },
          { key: 'step_ghz', label: 'Step', type: 'number', unit: 'GHz', min: 0, default: 0.01 },
          {
            key: 'save_step',
            label: 'Save fields every',
            type: 'number',
            integer: true,
            min: 0,
            default: 0,
            help: 'Every n-th frequency point; 0 = no field output.',
          },
          {
            key: 'adaptive_tolerance',
            label: 'Adaptive sweep tolerance',
            type: 'number',
            min: 0,
            default: 1e-3,
            help: 'Palace solves only the frequencies it needs and interpolates the rest within this tolerance (a reduced-order model): a fine sweep for the cost of a few solves. 0 = solve every point.',
          },
          {
            key: 'about_ports',
            label: 'Ports',
            type: 'computed',
            compute: () => 'every lumped and wave port, each excited in turn',
            help: 'Every port of the Ports panel is excited in turn, so one run gives the whole S-matrix (in the order of the port names). Every conductor is a perfect conductor; each junction is a lumped Lj ∥ Cj with the Model & GDS tab\'s values, never excited.',
          },
          {
            key: 'touchstone',
            label: 'Write a Touchstone file',
            type: 'checkbox',
            default: true,
            help: 'Also write the S-matrix as <project>.s<N>p (each port\'s reference impedance), fetched with the results - it opens in a Touchstone block of the scikit-rf schematic, in scikit-rf or in any RF tool.',
          },
          {
            key: 'junction_ports',
            label: 'Junctions as ports',
            type: 'checkbox',
            default: false,
            help: 'Each junction becomes a 50 Ω lumped port of the S-matrix (after the other ports, named after the junction) instead of a lumped Lj ∥ Cj: the Touchstone file the Modules page\'s Black-box quantization takes - it puts each junction\'s Lj back across its port.',
          },
        ],
      },
      palaceBoundaries('absorbing'),
      palaceMesh,
      palaceSolver({ amr: 0, tolerance: 1e-8 }),
    ],
  },
  {
    key: 'palace_transient',
    label: 'Transient',
    about: 'Time-domain response to a port excitation.',
    sections: [
      {
        title: 'Excitation',
        fields: [
          {
            key: 'excitation',
            label: 'Waveform',
            type: 'select',
            options: [
              { value: 'Sinusoidal', label: 'Sinusoidal' },
              { value: 'Gaussian', label: 'Gaussian pulse' },
              { value: 'DifferentiatedGaussian', label: 'Differentiated Gaussian' },
              { value: 'ModulatedGaussian', label: 'Modulated Gaussian' },
              { value: 'Ramp', label: 'Ramp' },
              { value: 'SmoothStep', label: 'Smooth step' },
            ],
            default: 'ModulatedGaussian',
          },
          { key: 'excitation_ghz', label: 'Frequency', type: 'number', unit: 'GHz', min: 0, default: 5 },
          { key: 'pulse_width_ns', label: 'Pulse width', type: 'number', unit: 'ns', min: 0, default: 1 },
        ],
      },
      {
        title: 'Time stepping',
        fields: [
          { key: 'max_time_ns', label: 'Simulated time', type: 'number', unit: 'ns', min: 0, default: 20 },
          { key: 'time_step_ps', label: 'Time step', type: 'number', unit: 'ps', min: 0, default: 10 },
          {
            key: 'save_step',
            label: 'Save every',
            type: 'number',
            integer: true,
            min: 0,
            default: 10,
            help: 'Every n-th time step; 0 = no field output.',
          },
          {
            key: 'integrator',
            label: 'Time integrator',
            type: 'select',
            options: [
              { value: 'Default', label: 'Default (generalized α)' },
              { value: 'ARKODE', label: 'ARKODE' },
              { value: 'CVODE', label: 'CVODE' },
              { value: 'RungeKutta', label: 'Runge-Kutta' },
            ],
            default: 'Default',
          },
        ],
      },
      palaceMesh,
      palaceSolver({ amr: 0, tolerance: 1e-8 }),
    ],
  },
  {
    key: 'palace_mode',
    label: 'Mode analysis',
    about: 'Propagation constant, effective index and characteristic impedance of the guided modes of a cross-section.',
    runnable: true,
    sections: [
      {
        title: 'Cross-section',
        component: 'xsection',
        fields: [],
      },
      {
        title: 'Mode problem',
        fields: [
          {
            key: 'freq_ghz',
            label: 'Frequency',
            type: 'number',
            unit: 'GHz',
            min: 0.001,
            default: 5,
            help: 'The frequency the modes are computed at (one frequency per run).',
          },
          { key: 'n_modes', label: 'Number of modes', type: 'number', integer: true, min: 1, max: 20, default: 1 },
          {
            key: 'target_index',
            label: 'Target effective index',
            type: 'number',
            min: 0.001,
            optional: true,
            placeholder: 'Auto (from the materials)',
            help: 'The modes are searched for near this effective index (kn / k0). Blank: Palace picks it from the materials - a CPW on silicon sits around 2.5, about sqrt((er + 1) / 2). Set it when the wanted mode is not the one found.',
          },
          { key: 'tolerance', label: 'Eigensolver tolerance', type: 'number', min: 0, default: 1e-6 },
          {
            key: 'save_modes',
            label: 'Modes whose fields are saved',
            type: 'number',
            integer: true,
            min: 0,
            max: 20,
            default: 0,
            help: 'Field files (for ParaView) of this many modes; 0 = none.',
          },
          {
            key: 'impedance',
            label: 'Characteristic impedance',
            type: 'checkbox',
            default: true,
            help: 'The voltage of each signal conductor is integrated along a straight line across the gap to the nearest ground metal on its layer, giving Z, L and C per unit length (power-voltage definition). A conductor with no ground beside it on its layer has none.',
          },
        ],
      },
      {
        title: 'Domain',
        fields: [
          {
            key: 'side_margin_um',
            label: 'Extra width beyond the line ends',
            type: 'number',
            unit: 'µm',
            min: 0,
            default: 0,
            help: 'Substrate and vacuum added beyond both ends of the line. The vacuum above and below, and the substrate, come from the Model & GDS tab; the outer wall is a perfect conductor.',
          },
        ],
      },
      {
        title: 'Mesh (Gmsh)',
        fields: [
          {
            key: 'mesh_min_um',
            label: 'Element size at the metal',
            type: 'number',
            unit: 'µm',
            min: 0,
            optional: true,
            placeholder: 'Auto (from the smallest feature)',
            help: 'Blank: a third of the smallest conductor width, thickness or gap, between 0.1 and 2 µm.',
          },
          {
            key: 'mesh_max_um',
            label: 'Element size far from the metal',
            type: 'number',
            unit: 'µm',
            min: 0,
            optional: true,
            placeholder: 'Auto (a tenth of the section width)',
          },
        ],
      },
      {
        title: 'Solver (Palace)',
        fields: [{ key: 'order', label: 'Finite-element order', type: 'number', integer: true, min: 1, max: 4, default: 2 }],
      },
    ],
  },
]
export const DEFAULT_PALACE_SIM = 'palace_eigenmode'

// The Mesh page's settings (tab key 'mesh'): the initial mesh of the design, made with Meshwell (services/mesh/). It
// is independent of any solver; Palace takes the mesh file as its input. The geometry comes from the Model & GDS tab.
export const MESH_TAB = {
  key: 'mesh',
  label: 'Mesh',
  sections: [
    {
      title: 'Element size',
      fields: [
        {
          key: 'edge_cells',
          label: 'Elements across a gap or trace',
          type: 'number',
          min: 0.5,
          max: 50,
          default: 4,
          help: 'The element size at each metal edge facing a gap is the local width there (the gap it faces or the trace it bounds, whichever is narrower) divided by this. More = finer edges everywhere, a bigger mesh.',
        },
        {
          key: 'growth',
          label: 'Growth away from edges',
          type: 'number',
          min: 0.01,
          max: 2,
          default: 0.3,
          help: 'How fast the element size grows with the distance from the nearest metal edge (µm per µm; 0.3 = each element about 30 % bigger than the one before it), up to the wavelength limit.',
        },
        {
          key: 'mesh_min_um',
          label: 'Smallest element',
          type: 'number',
          unit: 'µm',
          min: 0,
          optional: true,
          placeholder: 'Auto (0.2 µm)',
          help: 'A floor: no element smaller than this, even at a gap narrower than the elements across it ask for (junction leads).',
        },
        {
          key: 'mesh_max_um',
          label: 'Largest element',
          type: 'number',
          unit: 'µm',
          min: 0,
          optional: true,
          placeholder: 'Auto (the wavelength limit)',
          help: 'A cap: no element larger than this (half of it in the substrate). Blank: only the wavelength limit below (without one, an eighth of the chip size).',
        },
        {
          key: 'use_mesh_rules',
          label: 'Also use the fine-mesh rules',
          type: 'checkbox',
          default: false,
          help: 'Off (default): the sizing above alone makes the mesh. On: the element lengths of the Simulate page\'s fine-mesh rules refine it further - a rule on a whole conductor, the parts of a conductor, the ground-plane bands (each division at its own length) and the gap rules. Port rules do not apply.',
        },
      ],
    },
    {
      title: 'Wavelength',
      fields: [
        {
          key: 'freq_ghz',
          label: 'Solution frequency',
          type: 'number',
          unit: 'GHz',
          min: 0,
          optional: true,
          default: 10,
          placeholder: 'Blank = no wavelength limit',
          help: 'The frequency whose wavelength the element size is held to. Blank (or Elements per wavelength blank): no wavelength limit, only the sizes above.',
        },
        {
          key: 'per_wavelength',
          label: 'Elements per wavelength',
          type: 'number',
          min: 0,
          optional: true,
          default: 3,
          placeholder: 'Blank = no wavelength limit',
          help: 'No element is longer than the wavelength divided by this: in the vacuum the free-space wavelength at the solution frequency, in the substrate that wavelength / √εr (shorter). 3 is the usual starting point (like HFSS\'s λ/3 initial refinement); more gives a finer far field.',
        },
      ],
    },
  ],
}

// Every settings tab: the Ansys ones (shared model tab included), the Palace ones and the Mesh page's.
export const ALL_TABS = [...SIM_TABS, ...PALACE_TABS, MESH_TAB]
