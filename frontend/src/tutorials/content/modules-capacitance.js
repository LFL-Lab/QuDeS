// Section: Modules, the capacitance subtabs. QCap capacitance (/modules/qcap) runs SQuADDS's QCap network on components
// picked in the Design tab's design; Capacitance database (/modules/capacitance-db) browses the Q3D dataset QCap was
// trained on and compares QCap with Q3D on any of its designs.
//
// Automation: e2e/tutorials/setups.modules-capacitance.js puts a TransmonPocket in the Design tab, downloads the QCap
// model files and the dataset tables (the real downloads) and runs QCap once ahead of the tour, so the solver is
// compiled and the tour's own runs answer at once. Nothing is mocked; the download steps are already satisfied there.

const MODULES = { sel: '.sidebar-link', text: 'Modules', exact: true }
const subtab = (id) => `[data-tour="modules-subtab-${id}"]`
const field = (label) => `[aria-label="${label}"]`
const table = (label) => `table[aria-label="${label}"]`
const ESTIMATE = { sel: 'section[aria-label="QCap estimate"] button', text: 'Estimate' }
const MODELS_READY = 'section[data-qcap-models="present"]'
const DOWNLOAD = { sel: '.qcap-download button', text: 'Download' }
const GROUND_WARN = 'p.qcap-ground.warn'
const GROUND_OK = 'p.qcap-ground.ok'
const DATASET_DESIGN = 'ref/exp14/q3d_cap_0183'
const DESIGN_ROW = { sel: 'table[aria-label="Designs"] tbody tr', text: DATASET_DESIGN }

const openModules = {
  id: 'open-modules',
  title: 'Open Modules',
  text: 'Click **Modules** in the sidebar.',
  target: MODULES,
  placement: 'right',
  done: { route: '/modules' },
  do: [{ click: MODULES }],
}
const openSubtab = (id, label, done = { route: `/modules/${id}` }) => ({
  id: `open-${id}`,
  title: `Open the ${label} subtab`,
  text: `In the list of subtabs on the left of the page, click **${label}**.`,
  target: subtab(id),
  placement: 'right',
  done,
  do: [{ click: subtab(id) }],
})

export default {
  id: 'modules-capacitance',
  order: 9.3,
  title: 'Modules: capacitance with QCap',
  summary: "Get the capacitance matrix of components of your design in seconds from SQuADDS's QCap network, and compare QCap with Ansys Q3D on the dataset it was trained on.",
  tutorials: [
    {
      id: 'qcap-capacitance-of-a-qubit',
      title: 'Get the capacitance matrix of a qubit with QCap',
      summary: "Pick a qubit of the Design tab's design, run QCap and read its Maxwell capacitance matrix, with a margin that closes the ground around it.",
      level: 'beginner',
      minutes: 4,
      related: ['qcap-capacitance-database', 'lom-qubit-from-q3d'],
      keywords: ['QCap', 'SQuADDS', 'capacitance', 'capacitance matrix', 'Maxwell matrix', 'fF', 'pad', 'transmon',
        'TransmonPocket', 'margin', 'window', 'ground pocket', 'graph neural network', 'machine learning',
        'Q3D', 'QCap-Fast'],
      questions: [
        'how do I get the capacitance of my qubit pads without running q3d',
        'what is the total capacitance of my transmon',
        'quick capacitance estimate of a component in my layout',
        'the capacitance changes a lot when I change the margin',
        'why does qcap say the window cuts through the ground pocket',
        'the estimate button is grayed out',
        'can I use qcap on a flip chip',
      ],
      overview:
        "The **QCap capacitance** subtab of **Modules** takes the Design tab's design, the components you pick and a margin of metal around them, and runs SQuADDS's QCap network on them: a coarse thin-film method of moments corrected by graph networks trained on the SQuADDS_PlanarCapacitance Ansys Q3D designs. It answers in seconds with the Maxwell capacitance matrix of the nets in the window. QCap was trained on conductors in a closed ground pocket, so the page tells you whether your window closes the ground around the pick.",
      setup: ['qcap-design-ready'],
      steps: [
        openModules,
        openSubtab('qcap', 'QCap capacitance'),
        {
          id: 'pick',
          title: 'Pick the qubit',
          text: "The page builds the Design tab's design and lists its components. Tick **TP1** (or click the qubit in the view on the left).",
          detail: 'Every net in the window that you did not pick stays in the solve, held at 0 V, as Q3D does, so its screening is in the numbers.',
          target: field('Pick TP1'),
          placement: 'left',
          done: { checked: { sel: field('Pick TP1'), is: true } },
          do: [{ check: field('Pick TP1') }],
          hint: 'The list appears once the build is done. If the page says the Design tab has no design yet, make one on the Design page first.',
        },
        {
          id: 'download',
          title: 'Download the QCap models',
          text: 'The first time, the model files are not here yet. Click **Download** (from the Hugging Face Hub, MIT license). The line goes away when they are in.',
          detail: 'The files go into the app\'s own data folder (user_data/squadds/QCap) and each is checked against its published sha256 before it is kept. Nothing downloads on its own.',
          target: '.qcap-download',
          placement: 'left',
          done: { appear: MODELS_READY },
          do: [{ click: DOWNLOAD }],
        },
        {
          id: 'margin-small',
          title: 'Try a small margin',
          text: 'In **Margin (µm)** type `200`. Metal this far around the qubit is included, and everything is clipped there.',
          target: field('Margin (µm)'),
          placement: 'bottom',
          done: { value: { sel: field('Margin (µm)'), equals: '200' } },
          do: [{ fill: field('Margin (µm)'), value: '200' }],
        },
        {
          id: 'estimate-small',
          title: 'Run QCap',
          text: 'Click **Estimate**. With a 200 µm margin the window cuts through the ground pocket of the TransmonPocket, and a warning says so above the matrix.',
          detail: 'The very first run compiles the solver, which can take up to a few minutes once; afterwards a qubit takes about a second.',
          target: ESTIMATE,
          placement: 'bottom',
          done: { appear: GROUND_WARN },
          do: [{ click: ESTIMATE }],
        },
        {
          id: 'margin-large',
          title: 'Widen the margin',
          text: 'Type `400` in **Margin (µm)**, so the window takes in the whole pocket and some ground beyond it.',
          target: field('Margin (µm)'),
          placement: 'bottom',
          done: { value: { sel: field('Margin (µm)'), equals: '400' } },
          do: [{ fill: field('Margin (µm)'), value: '400' }],
        },
        {
          id: 'estimate-large',
          title: 'Run QCap again',
          text: 'Click **Estimate**. Now the line above the matrix says the ground closes around the selection and how many µm of ground are left to the edge of the window.',
          detail: 'QCap was trained on conductors in a closed pocket of ground, and a thin ring of ground beyond it makes the estimate less reliable. Where the window cuts through the pocket, its numbers may read low.',
          target: ESTIMATE,
          placement: 'bottom',
          done: { appear: GROUND_OK },
          do: [{ click: ESTIMATE }],
        },
        {
          id: 'matrix',
          title: 'Read the capacitance matrix',
          text: 'The **Capacitance matrix (fF)** has one row per net: **TP1** and **TP1#2** are the two pads (the junction is left open, so they are separate nets). The diagonal is each pad\'s total capacitance, off the diagonal their (negative) coupling. Ground is the reference.',
          target: table('Capacitance matrix (fF)'),
          placement: 'left',
          done: { next: true },
        },
        {
          id: 'lom',
          title: 'Turn it into qubit parameters',
          text: 'Under the matrix, the **LOM** panel takes this matrix and the junction it found between the two pads (with its LJ) and gives the qubit frequency, anharmonicity and EJ / EC.',
          target: '.cap-lom',
          placement: 'left',
          done: { next: true },
        },
      ],
      tips: [
        '**QCap-Fast** answers in under a tenth of a second, but only for the component families QCap was trained on; its own note says to use QCap for anything that matters.',
        'The notes under the matrix say when the layout leaves what QCap was trained on: more than 7 conductors, another substrate than 350 µm silicon, or a net that the window cut in two.',
        'Save simulation results keeps the matrix in the Simulation Tracker.',
      ],
      troubleshooting: [
        { problem: 'The Estimate button is grayed out', fix: 'Pick at least one component, and download the QCap models with the **Download** button if the line asking for them is shown.' },
        { problem: 'A warning says the window does not close the ground around the selection', fix: 'Raise **Margin (µm)** until the line above the matrix says the ground closes around the selection, then click **Estimate** again.' },
        { problem: 'It says "QCap handles one chip face; this selection spans a flip-chip pair"', fix: 'QCap knows one chip face and no gap. Pick components of one chip that has no flipped chip over them, or use a Q3D or Palace simulation for the flip chip.' },
        { problem: 'The first Estimate takes more than a minute', fix: 'The first QCap run compiles its solver once (up to a few minutes). Later runs take seconds.' },
        { problem: 'The page says the Design tab has no design yet', fix: 'Make or open a design on the **Design** page, then come back to **QCap capacitance**.' },
      ],
    },

    {
      id: 'qcap-capacitance-database',
      title: 'Compare QCap with Ansys Q3D on the capacitance dataset',
      summary: 'Browse the Q3D capacitance dataset QCap was trained on, open a TransmonPocket design and compare QCap with its Q3D matrix entry by entry.',
      level: 'intermediate',
      minutes: 4,
      prerequisites: ['qcap-capacitance-of-a-qubit'],
      related: ['qcap-capacitance-of-a-qubit'],
      keywords: ['QCap', 'SQuADDS', 'dataset', 'Q3D', 'PlanarCapacitance', 'capacitance database', 'training data',
        'validation', 'in-sample', 'compare', 'accuracy', 'family', 'split', 'QCap-Fast'],
      questions: [
        'how accurate is qcap against q3d',
        'where is the data qcap was trained on',
        'can I see the q3d capacitance matrix of a transmon pocket design',
        'compare the machine learning capacitance with ansys',
        'what does in-sample mean on the capacitance database',
        'the compare button is grayed out',
      ],
      overview:
        'The **Capacitance database** subtab browses SQuADDS_PlanarCapacitance, the Ansys Q3D capacitance matrices of planar layouts that QCap was trained on: capacitors, Xmon and TransmonPocket qubits and generated layouts. Open a design to see its layout and Q3D matrix, and **Compare** solves it with QCap (and QCap-Fast) and marks every entry with its difference from Q3D. QCap was trained on every labeled design, so its match there says how well it learned the data, not how it does on a new layout.',
      setup: ['qcap-dataset-ready'],
      steps: [
        openModules,
        // done once the page knows whether the tables are here, so the download step below is judged on the real state
        openSubtab('capacitance-db', 'Capacitance database', { appear: 'section[aria-label="Designs"]:not([data-qcap-dataset="loading"])' }),
        {
          id: 'download',
          title: 'Download the dataset tables',
          text: 'The first time, click **Download** to fetch the dataset tables (about 32 MB from the Hugging Face Hub, CC-BY-4.0). The filters and the list of designs appear when they are in.',
          target: '.qcap-download',
          placement: 'right',
          done: { appear: field('Family') },
          do: [{ click: DOWNLOAD }],
        },
        {
          id: 'family',
          title: 'Choose a family',
          text: 'In **Family** choose **TransmonPocket**. The line under the filters gives how many designs it has, how many have a Q3D matrix and how they are split.',
          detail: '**Split** keeps the validation designs (**val**) by default: designs the networks were checked on while training.',
          target: field('Family'),
          placement: 'right',
          done: { value: { sel: field('Family'), equals: 'TransmonPocket' } },
          do: [{ select: field('Family'), value: 'TransmonPocket' }],
        },
        {
          id: 'open-design',
          title: 'Open a design',
          text: `Click the first row, **${DATASET_DESIGN}**. Its layout appears on the right (ground gray, nets colored), with the Q3D matrix under it.`,
          detail: 'The dataset names the nets G, N, S, P1, ... in the order of the conductor bodies in the layout; the legend under the drawing maps them to the colors.',
          target: DESIGN_ROW,
          placement: 'right',
          done: { appear: table('Q3D capacitance matrix (fF)') },
          do: [{ click: DESIGN_ROW }],
        },
        {
          id: 'compare',
          title: 'Compare QCap with Q3D',
          text: 'Leave **QCap** ticked and click **Compare**. A summary table gives the largest and median differences, and every entry of the QCap matrix shows its difference from Q3D in %.',
          target: { sel: 'button', text: 'Compare', exact: true },
          placement: 'left',
          done: { appear: table('Differences') },
          do: [{ click: { sel: 'button', text: 'Compare', exact: true } }],
        },
        {
          id: 'read',
          title: 'Read the differences',
          text: 'The colors mark entries within 1 % of Q3D, between 1 and 3 %, and more. The note under the matrices reminds you that QCap was trained on this design: the agreement is in-sample.',
          target: table('Differences'),
          placement: 'left',
          done: { next: true },
        },
      ],
      tips: [
        'Tick **QCap-Fast** too to see how far the screening model is from QCap and from Q3D on the same design.',
        'Designs in the **test** split with no Q3D matrix are held out: Compare then shows QCap alone.',
      ],
      troubleshooting: [
        { problem: 'The Compare button is grayed out', fix: 'Tick at least one of **QCap** and **QCap-Fast**, and download the QCap models if the line asking for them is shown.' },
        { problem: 'No design matches', fix: 'Clear the **Nets** and **Design id** filters, or set **Split** to **Any**.' },
        { problem: 'Opening a design takes a few seconds', fix: 'The layout of a design is fetched from the Hub the first time it is opened, then kept in the app\'s data folder.' },
      ],
    },
  ],
}
