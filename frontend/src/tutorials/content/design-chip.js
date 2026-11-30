// Section: Design, templates, chip stacks and the ground plane. Features of the Design page (/design) that the basic and
// advanced Design tutorials do not teach: templates (File > Save as template… / New from template…), stacks of chips for a
// flip chip (the Chip stack tab, bumps and hardstops, the 3D view, Send stack to Simulate), designs from target parameters
// (From targets, SQuADDS), the ground plane's own tools (Check ground and its fixes, ground patches, ground fillets, flux
// holes), the etch bias, and starting a Component builder drawing from a library component (From library).
//
// Start states for the automation live in e2e/tutorials/setups.design-chip.js. Everything uses Qiskit Metal on the made-up
// example foundry profile of docs/foundry, or as many chips as wanted with No foundry.

import { CANVAS, DESIGN, INSTANCES, INSTANCE_ROWS, STATUS, SVG } from './_design-shared.js'

// ---- target helpers (stable hooks first: aria-labels, classes, then data-tour attributes in Layout.jsx)
const NOTICE = '.layout-banner[role="status"]'
const DESIGN_NAME = '[data-tour="design-name"]'
const FILE_MENU = '[data-tour="design-file"]'
const SAVE = '[data-tour="design-save"]'
const SEND = '[data-tour="design-send"]'
const SAVE_AS_TEMPLATE = '[data-tour="design-save-as-template"]'
const ASK_NAME = '.ask-dialog input' // the app's own name box (Save as template)
const ASK_OK = '.ask-dialog button[type="submit"]'
const NEW_FROM_TEMPLATE = '[data-tour="design-new-from-template"]'
const TEMPLATES = '[aria-label="Templates"]'
const template = (name) => ({ sel: `${TEMPLATES} li button.btn-small`, text: name, exact: true })
const SIDE_CHIP = '[data-tour="side-tab-stack"]' // "Chip" for a single chip, "Chip stack" for a stack
const SIDE_GROUND = '[data-tour="side-tab-ground"]' // "Ground & checks"
const STACK_PRESET = '[aria-label="Stack preset"]'
const CHIP_LIST = '[aria-label="Chips, top of the stack first"]'
const CHIP_TABS = '[aria-label="Chip being designed"]'
const chipTab = (label) => ({ sel: '.layout-chip-tab', text: label })
const XRAY = { sel: '.layout-chip-tabs label', text: 'X-ray' }
const VIEW_3D = '[data-tour="stack-3d-view"]'
const SCENE_3D = '[data-testid="stack-view-3d"]'
const view3d = (label) => ({ sel: '[aria-label="View from"] button', text: label, exact: true })
const ADD_CHIP = { sel: '.stack-panel button', text: 'Add a chip' }
const KINDS = '[aria-label="What to place"]'
const kind = (label) => ({ sel: `${KINDS} button`, text: label })
const placeButton = (label) => ({ sel: '[aria-label="How to place them"] button', text: label })
const COUNTS = '[aria-label="Counts"]'
const FIXTURES = '[aria-label="Bumps, hardstops and flux holes"]'
const SIZE_NEW = '[aria-label="Size of new ones"]'
const SHAPE_NEW = '[aria-label="Shape of new ones"]'
const UBM = '[aria-label="UBM square"]'
const CLEARANCE = '[aria-label="Hardstop clearance"]'
const PITCH_X = '[aria-label="Center spacing x"]'
const PITCH_Y = '[aria-label="Center spacing y"]'
const EDGE = '[aria-label="Distance from edge"]'
const GAP_STRUCT = '[aria-label="Gap to structures"]'
const PART_BUMP = '[aria-label="IndiumBump shape"]'
const CHECK_GROUND = '[data-tour="design-check-ground"]'
const DRC_PANEL = 'section[aria-label="Design rule check"]'
const DRC_SUMMARY = '[data-testid="drc-summary"]'
const FINDING = '[data-testid="drc-violations"] .drc-marker'
const fixButton = (label) => ({ sel: '.drc-fixes button', text: label, exact: true })
const PATCHES = 'section[aria-label="Ground patches"]'
const FILLETS = 'section[aria-label="Ground fillets"]'
const PICK_CORNERS = { sel: `${FILLETS} button`, text: 'Pick corners' }
const CORNER_PICK = '[data-testid="corner-pick"]'
const APPLY_CORNERS = { sel: `${CORNER_PICK} button`, text: 'Apply to' }
const FILLET_RADIUS = '[aria-label="Radius of the corners picked (µm)"]'
const ETCH = '[aria-label="Etch bias (µm)"]'
const SQUADDS = '[data-tour="design-squadds"]'
const SQ_DIALOG = '[aria-label="Design from targets (SQuADDS)"]'
const SQ_TABLE = '[aria-label="Closest designs"]'
const QUBIT_F = '[aria-label="Qubit frequency (GHz)"]'
const NUM_DESIGNS = '[aria-label="Number of designs"]'
const BUILDER_LINK = { sel: 'a.btn', text: 'Component builder' }
const FROM_LIBRARY = { sel: '.layout-actions button', text: 'From library' }
const LIB_DIALOG = '[aria-label="Start from a library component"]'
const LIB_SEARCH = '[aria-label="Search the library"]'
const COMPONENT_NAME = '[aria-label="Component name"]'
const BUILDER_SAVE = { sel: '.layout-actions button.btn-primary', text: 'Save' }
// a target spec as the base of a done condition: { sel, text, exact, nth } plus the condition's own keys
const flat = (spec, extra) => ({ ...(typeof spec === 'string' ? { sel: spec } : spec), ...extra })

// ---- requirement helpers
const needStack = {
  route: DESIGN,
  check: { appear: CHIP_TABS },
  message: 'Make the design a stack first: in the **Chip** tab on the right pick **Flip chip** under **Stack** (needs a foundry profile with presets, see docs/foundry), or with no foundry type 2 in **Chips in the stack**.',
  tutorial: 'start-flip-chip-stack',
}
const needBuilt = (message) => ({
  route: DESIGN,
  check: { count: { sel: INSTANCE_ROWS, gte: 1 } },
  message,
  tutorial: 'add-components-from-library',
})

export default {
  id: 'design-chip',
  order: 2.7,
  title: 'Design: templates, stacks and the ground plane',
  summary: 'Start from templates, design flip-chip stacks with bumps, find layouts from target parameters, and check and shape the ground plane.',
  tutorials: [
    // ------------------------------------------------------------------------------------------ 1
    {
      id: 'design-templates',
      title: 'Save a design as a template and start from one',
      summary: 'Keep a design as a template with File > Save as template…, then start a new design from it with File > New from template….',
      level: 'beginner',
      minutes: 3,
      prerequisites: ['save-design'],
      related: ['start-new-design', 'reopen-saved-design'],
      setup: ['chip-templates'],
      requires: [needBuilt('Place a component first: **Save as template…** is grayed out for an empty design. See [Find and add components](tutorial:add-components-from-library).')],
      keywords: ['template', 'templates', 'design_templates', 'starting point', 'boilerplate', 'reuse', 'copy a design', 'new from template', 'save as template', 'standard chip'],
      questions: [
        'I want to reuse the same starting layout for every new chip',
        'how do I make a template from my design',
        'where are the templates kept',
        'can my colleagues use my template',
        'how do I start a new design from a template without changing the template',
        'how do I delete a template I do not need any more',
      ],
      overview:
        'A template is a design to start new designs from: your standard chip with its launchpads, a qubit with its readout, a whole flip-chip stack. Templates are kept with the code, in the repository\'s `design_templates` folder, so a commit and a push share them with everyone who uses the app. Starting from a template gives you a new design with no name: the template itself never changes.',
      steps: [
        {
          id: 'file-menu',
          title: 'Open the File menu',
          text: 'Click **File** in the bar above the canvas. Besides **New** and **Open…** the menu has **New from template…** and **Save as template…**.',
          route: DESIGN,
          target: FILE_MENU,
          placement: 'bottom',
          done: { appear: SAVE_AS_TEMPLATE },
          do: [{ wait: 1500 }, { click: FILE_MENU }],
        },
        {
          id: 'save-as-template',
          title: 'Click Save as template…',
          text: 'Click **Save as template…**. A box **Save as template** opens and asks for the **Name of the template (letters, digits and underscores)**.',
          target: SAVE_AS_TEMPLATE,
          placement: 'right',
          done: { appear: ASK_NAME },
          do: [{ click: SAVE_AS_TEMPLATE }],
          hint: 'The entry is grayed out while the design is empty or a save is running.',
        },
        {
          id: 'template-name',
          title: 'Name the template',
          text: 'Type `qubit_launchpad` and click **Save template** (or press [[Enter]]).',
          target: ASK_NAME,
          placement: 'bottom',
          done: { text: { sel: NOTICE, includes: 'Saved as template' } },
          do: [{ fill: ASK_NAME, value: 'qubit_launchpad' }, { click: ASK_OK }],
          hint: 'A name with spaces or other signs is refused: the line under the field says why and **Save template** stays grayed out.',
        },
        {
          id: 'saved',
          title: 'Read where it went',
          text: 'The banner says "Saved as template qubit_launchpad (…)" with the file\'s path, and that it is in the repository\'s `design_templates` folder: commit and push it to share it.',
          target: NOTICE,
          placement: 'bottom',
          done: { next: true },
          detail: 'A template keeps everything the design has: the engine, the chip or the stack of chips, the components, the connections, the bumps and the ground edits. Saving again under the same name asks first: "There is a template qubit_launchpad already. Replace it with this design?"',
        },
        {
          id: 'file-menu-again',
          title: 'Open the File menu again',
          text: 'Click **File** once more to start a design from the template.',
          target: FILE_MENU,
          placement: 'bottom',
          done: { appear: NEW_FROM_TEMPLATE },
          do: [{ click: FILE_MENU }],
        },
        {
          id: 'new-from-template',
          title: 'Click New from template…',
          text: 'Click **New from template…**. A panel **New from template** lists every template with its engine (and the number of chips for a stack), and the folder they are read from.',
          target: NEW_FROM_TEMPLATE,
          placement: 'right',
          done: { appear: TEMPLATES },
          do: [{ click: NEW_FROM_TEMPLATE }],
        },
        {
          id: 'pick',
          title: 'Pick the template',
          text: 'Click **qubit_launchpad**. The design on the canvas has components, so a box asks "Start a new design from the template qubit_launchpad? It replaces the design on the canvas (Undo brings it back)." Click **OK**.',
          target: [template('qubit_launchpad'), `${TEMPLATES} li button.btn-small`],
          placement: 'bottom',
          done: { text: { sel: NOTICE, includes: 'Started from the template' } },
          do: [{ click: [template('qubit_launchpad'), `${TEMPLATES} li button.btn-small`] }],
          detail: 'The bin next to each template deletes it after a confirmation. The folder is under version control, so a deleted template can be brought back from git.',
        },
        {
          id: 'name',
          title: 'Give the new design its own name',
          text: 'The banner says "Started from the template qubit_launchpad. Save it under a name of its own; the template stays as it is." The **Name** box is empty: type `my_first_chip`.',
          target: DESIGN_NAME,
          placement: 'bottom',
          done: { value: { sel: DESIGN_NAME, equals: 'my_first_chip' } },
          do: [{ fill: DESIGN_NAME, value: 'my_first_chip' }],
        },
        {
          id: 'save',
          title: 'Save it as a design',
          text: 'Click **Save** when you want to keep it. The first Save of a design started from a template asks where it goes and under what name, like any new design.',
          target: SAVE,
          placement: 'bottom',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'Save as template… is grayed out',
          fix: 'The design is empty (no components and no stack) or a save is running. Place a component first.',
        },
        {
          problem: 'It says "A template name is letters, digits and underscores, not starting with a digit."',
          fix: 'Use a name such as `qubit_launchpad` or `my_chip`: no spaces, dashes or dots, and not starting with a number.',
        },
        {
          problem: 'The panel says "No templates yet"',
          fix: 'The `design_templates` folder has no template. Make one with **File** > **Save as template…** from the design that is open, or pull the repository if your team keeps them there.',
        },
        {
          problem: 'My colleague cannot see the template I saved',
          fix: 'Templates are files in the repository\'s `design_templates` folder. Commit and push the new `qubit_launchpad.design.json` file (named after the template); your colleague pulls it.',
        },
        {
          problem: 'I started from a template by mistake and lost my design',
          fix: 'Click **Undo** (or press [[Ctrl+Z]]) straight away: the design you had comes back.',
        },
      ],
      tips: ['A template can be a whole flip-chip stack: the list says how many chips it has.'],
    },

    // ------------------------------------------------------------------------------------------ 2
    {
      id: 'start-flip-chip-stack',
      title: 'Make your design a flip-chip stack',
      summary: 'Turn a single chip into a flip chip with the Stack preset, set each chip, and design one chip at a time with the chip tabs and X-ray.',
      level: 'intermediate',
      minutes: 5,
      prerequisites: ['add-components-from-library'],
      related: ['place-bumps-and-hardstops', 'view-stack-in-3d-and-simulate'],
      setup: ['chip-single-launchpad'],
      keywords: ['flip chip', 'stack', 'chip stack', 'two chips', 'multi chip', 'interposer', 'level 2', 'face down', 'flipped', 'carrier chip', 'gap', 'bump height', 'x-ray', 'add a chip'],
      questions: [
        'how do I design a flip chip',
        'I need a second chip on top of the first one',
        'where do I set the gap between the two chips',
        'why is my top chip drawn mirrored',
        'how do I put components on the top chip',
        'how do I see the other chip through the one I am drawing',
        'the chip size boxes in the top bar disappeared',
        'why is Add a chip grayed out',
      ],
      overview:
        'A stack is two or more chips designed together: a flip chip is a chip turned face down over a carrier chip, held by indium bumps a few micrometers high. Every chip has its own components, built alone in its own frame, and the stack knows how they sit over each other, so the bumps, the 3D view and Simulate get every height right without you typing a single z.',
      steps: [
        {
          id: 'chip-tab',
          title: 'Open the Chip tab',
          text: 'On the right, click the tab **Chip** (it is called **Chip stack** once the design has more than one chip).',
          route: DESIGN,
          target: SIDE_CHIP,
          placement: 'left',
          done: { appear: STACK_PRESET },
          do: [{ click: SIDE_CHIP }],
        },
        {
          id: 'preset',
          title: 'Choose Flip chip',
          text: 'In **Stack** choose **Flip chip (2 chips)**. This list comes from a foundry profile with presets (copy docs/foundry/example.json into the foundry folder); with **No foundry** there is no list, and you type 2 in **Chips in the stack** instead. The design becomes two chips: Level 1 at the bottom with your components, and Level 2 above it, face down. A row of chip tabs appears above the canvas.',
          target: STACK_PRESET,
          placement: 'left',
          done: { appear: CHIP_TABS },
          do: [{ select: STACK_PRESET, value: 'flip' }],
          detail: 'The presets are the foundry\'s, from its profile (docs/foundry): a single chip or a flip chip with the sizes and thickness it fixes. A thickness the profile does not give, and every gap between two chips, start empty for you to type: the app has no built-in ones. With **No foundry** (the box next to **Run DRC**) you type how many chips you want instead. Picking a preset again for a stack asks first, because the components go back to the bottom chip and the bumps are removed.',
        },
        {
          id: 'chips',
          title: 'The chips, top of the stack first',
          text: 'Each chip has a **Name (optional)**, **Material**, **Width (mm)**, **Height (mm)**, **Thickness (mm)**, **Offset x (mm)** and **Offset y (mm)** (where its center sits), and **Patterned face down (flipped)**. The line under it says how far above the chip below it is and at what height its patterned face lies. A size still to be typed is an empty box marked **set**.',
          target: CHIP_LIST,
          placement: 'left',
          done: { next: true },
          detail: 'The arrows move a chip up or down the stack and the bin removes it (with its components, after a confirmation). While there is a stack, the bottom chip\'s size is the design\'s chip size, so the **Chip (mm)** boxes in the top bar are hidden.',
        },
        {
          id: 'name-chip',
          title: 'Name the top chip',
          text: 'Type `readout` in the **Name (optional)** box of Level 2. The chip is now called "Level 2 · readout" everywhere: in the tabs, the list and Simulate.',
          target: '[aria-label="chip2 name"]',
          placement: 'left',
          done: { text: { sel: CHIP_TABS, includes: 'readout' } },
          do: [{ fill: '[aria-label="chip2 name"]', value: 'readout' }],
        },
        {
          id: 'gap',
          title: 'Set the gap between the chips',
          text: 'Between the two chips, **Gap Level 2 · readout ↕ Level 1** is the vacuum gap between their metal: the height of the bumps. It starts empty and marked, since the gap is yours to choose. Type `12` (µm).',
          target: '[aria-label="Gap between chip2 and chip1"]',
          placement: 'left',
          done: { value: { sel: '[aria-label="Gap between chip2 and chip1"]', equals: '12' } },
          do: [{ fill: '[aria-label="Gap between chip2 and chip1"]', value: '12' }],
        },
        {
          id: 'tabs',
          title: 'The chip tabs',
          text: 'Above the canvas there is one tab per chip, top of the stack first. The canvas shows one chip at a time, in its own frame, and a component you add from the library goes on that chip.',
          target: CHIP_TABS,
          placement: 'bottom',
          done: { next: true },
        },
        {
          id: 'level-2',
          title: 'Design the top chip',
          text: 'Click the tab **Level 2 · readout**. The canvas now shows the flip chip as seen from the top of the stack, through the chip: the way it lies in the assembly.',
          target: chipTab('Level 2'),
          placement: 'bottom',
          done: { attr: flat(chipTab('Level 2'), { name: 'aria-selected', equals: 'true' }) },
          do: [{ click: chipTab('Level 2') }],
          detail: 'Untick **Seen from the top** to turn the face-down chip over and see it from its own patterned face, the mirror image. That is the frame the chip\'s own script is written in.',
        },
        {
          id: 'xray',
          title: 'X-ray',
          text: '**X-ray** (on by default) draws the metal of the other chips through this one, each in its chip\'s color with a dashed outline of the chip, so you can line up what faces each other across the gap. The x-ray cannot be picked or dragged.',
          target: XRAY,
          placement: 'bottom',
          done: { next: true },
        },
        {
          id: 'add-chip',
          title: 'More chips',
          text: '**Add a chip** puts one more chip on top, facing the other way from the one below it, with its **Thickness (mm)** and its gap to the chip below empty for you to type. It is grayed out while a chip still lacks either, and a line under it says which ("To set: …").',
          target: ADD_CHIP,
          placement: 'left',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'My top chip looks mirrored',
          fix: 'A face-down chip is designed as seen from its own patterned face, the mirror image of how it lies in the assembly. Tick **Seen from the top** above the canvas to see it as it lies over the chip below.',
        },
        {
          problem: 'The components I add land on the wrong chip',
          fix: 'A component goes on the chip whose tab is selected above the canvas. To move one, select it and change **On chip** in its properties (refused while it has connections).',
        },
        {
          problem: 'The Chip (mm) boxes in the top bar are gone',
          fix: 'With a stack the bottom chip\'s **Width (mm)** and **Height (mm)** in the **Chip stack** tab are the chip size.',
        },
        {
          problem: 'I cannot connect a pin on one chip to a pin on the other',
          fix: 'A connection stays on one chip; the build refuses one that joins two. Chips are joined by bumps (see [Place indium bumps and hardstops](tutorial:place-bumps-and-hardstops)).',
        },
        {
          problem: 'I want only one chip again',
          fix: 'Choose **Single chip** in **Stack** (it asks first). The components go back to the one chip and the bumps are removed.',
        },
        {
          problem: 'Add a chip is grayed out, or the build says a chip has no thickness or gap',
          fix: 'Every chip needs a **Thickness (mm)** and every chip above the bottom one a gap to the chip below; nothing is filled in for you. Type them in the boxes marked **set** (the line under **Add a chip** lists what is missing).',
        },
      ],
    },

    // ------------------------------------------------------------------------------------------ 3
    {
      id: 'place-bumps-and-hardstops',
      title: 'Place indium bumps and hardstops between the chips',
      summary: 'Set the size and shape of the bumps and hardstops, put them down one at a time on the canvas, read the bump rules, and edit a selected one.',
      level: 'intermediate',
      minutes: 5,
      prerequisites: ['start-flip-chip-stack'],
      related: ['view-stack-in-3d-and-simulate', 'add-flux-holes'],
      setup: ['chip-flip-stack'],
      requires: [needStack],
      keywords: ['bump', 'indium bump', 'hardstop', 'spacer', 'ubm', 'underbump', 'bump rules', 'corner zone', 'bump grid', 'pitch', 'stands on', 'flip chip'],
      questions: [
        'how do I add indium bumps',
        'the bump does not go down where I click',
        'it says bumps must keep a minimum distance apart',
        'what is a hardstop for',
        'how do I make a grid of bumps',
        'how do I change the size of a bump',
        'why are the corners of the chip hatched',
        'why is One at a time grayed out',
        'where do I set the UBM square under the bumps',
        'how do I draw my own bump shape',
      ],
      overview:
        'Indium bumps join the facing metal of two chips (ground to ground, usually) and set the gap between them; hardstops are silicon posts that keep the gap. Both are given in the frame the chips share and are drawn on every chip\'s canvas. A bump stands on one chip and reaches the chip above it.',
      steps: [
        {
          id: 'stack-tab',
          title: 'Open the Chip stack tab',
          text: 'On the right, click **Chip stack**. Under the chips, **Bumps, hardstops and flux holes** holds everything that is placed many at a time.',
          route: DESIGN,
          target: SIDE_CHIP,
          placement: 'left',
          done: { appear: KINDS },
          do: [{ click: SIDE_CHIP }],
        },
        {
          id: 'kinds',
          title: 'What to place',
          text: 'Three buttons choose what you place: **Indium bump** (chosen now), **Hardstop** and **Flux hole**. **Stands on** says which chip a bump or hardstop stands on.',
          target: KINDS,
          placement: 'left',
          done: { next: true },
          detail: 'The app has no built-in bump or hardstop: their size, their shape, the underbump (UBM) square under a bump and the opening around a hardstop are yours to set. The boxes start empty and marked **set**, and nothing can be placed until they are filled.',
        },
        {
          id: 'bump-shape',
          title: 'Choose the bump shape',
          text: 'In **Shape** choose **round**. The size box is now called **Diameter (µm)**.',
          target: SHAPE_NEW,
          placement: 'left',
          done: { value: { sel: SHAPE_NEW, equals: 'round' } },
          do: [{ select: SHAPE_NEW, value: 'round' }],
        },
        {
          id: 'bump-size',
          title: 'Type the bump diameter',
          text: 'Type `24` in **Diameter (µm)**. New bumps get this size.',
          target: SIZE_NEW,
          placement: 'left',
          done: { value: { sel: SIZE_NEW, equals: '24' } },
          do: [{ fill: SIZE_NEW, value: '24' }],
        },
        {
          id: 'ubm',
          title: 'Type the UBM square',
          text: 'Type `36` in **UBM square (µm)**: the side of the underbump metal square centered under every bump of the design, on both chips it touches.',
          target: UBM,
          placement: 'left',
          done: { value: { sel: UBM, equals: '36' } },
          do: [{ fill: UBM, value: '36' }],
        },
        {
          id: 'part-shape',
          title: 'Or draw the bump once',
          text: '**Define IndiumBump shape** opens the Component Builder on a new, empty IndiumBump: draw the bump (a shape named `bump`) and its UBM square (`ubm`, and `ubm_top` on the chip above), and save. Every bump then takes that shape, the size boxes are locked to it, and **Edit IndiumBump shape**, grayed out until the shape exists, opens it again.',
          target: PART_BUMP,
          placement: 'left',
          done: { next: true },
          detail: 'Hardstops have the same pair of buttons for a HardStop component (its `post` and its `clearance`). Any other shape with a GDS layer of its own is drawn around every bump or hardstop too.',
        },
        {
          id: 'one-at-a-time',
          title: 'Click One at a time',
          text: 'Under the fields click **One at a time**, now that the diameter, the shape and the UBM square are set. The pointer becomes a crosshair with a ghost of the bump, and the corner zones of every chip (250 µm in the example profile) are drawn hatched: no bump may go there.',
          target: placeButton('One at a time'),
          placement: 'left',
          done: { attr: flat(placeButton('One at a time'), { name: 'aria-pressed', equals: 'true' }) },
          do: [{ click: placeButton('One at a time') }],
        },
        {
          id: 'put-bump',
          title: 'Click on the chip',
          text: 'Click on the chip, away from the corners. A bump is put down and selected, and the counts under the panel say "1 bumps".',
          target: CANVAS,
          placement: 'auto',
          done: { text: { sel: COUNTS, includes: '1 bumps' } },
          do: [{ click: SVG, at: [0.62, 0.4] }],
          clip: true,
          detail: 'The bump rules come from the foundry profile; here they are those of the example profile in docs/foundry: at least 25 µm between two bumps on a chip, edge to edge, and none in the 250 µm square in each corner of every chip. With **No foundry** bumps only may not overlap. A click that would break them puts nothing down and the banner says why, for example "Bumps keep at least 25 µm apart, edge to edge: …".',
        },
        {
          id: 'properties',
          title: 'Its properties',
          text: 'The selected bump\'s box **Properties of B1** has its **x (mm)** and **y (mm)** in the shared frame, its size, its **Shape** and **Stands on**. Once you have drawn an IndiumBump shape, the size and shape come from it instead. Drag a bump on the canvas to move it.',
          target: '[aria-label="Properties of B1"]',
          placement: 'left',
          done: { next: true },
        },
        {
          id: 'hardstop',
          title: 'Switch to Hardstop',
          text: 'Click **Hardstop** in the row of kinds. Its size, shape and clearance are empty, so **One at a time** turns off until you set them; the bump\'s sizes are kept for when you switch back.',
          target: kind('Hardstop'),
          placement: 'left',
          done: { attr: flat(kind('Hardstop'), { name: 'aria-checked', equals: 'true' }) },
          do: [{ click: kind('Hardstop') }],
        },
        {
          id: 'hardstop-shape',
          title: 'Choose the hardstop shape',
          text: 'In **Shape** choose **square**.',
          target: SHAPE_NEW,
          placement: 'left',
          done: { value: { sel: SHAPE_NEW, equals: 'square' } },
          do: [{ select: SHAPE_NEW, value: 'square' }],
        },
        {
          id: 'hardstop-size',
          title: 'Type the hardstop side',
          text: 'Type `80` in **Side (µm)**.',
          target: SIZE_NEW,
          placement: 'left',
          done: { value: { sel: SIZE_NEW, equals: '80' } },
          do: [{ fill: SIZE_NEW, value: '80' }],
        },
        {
          id: 'clearance',
          title: 'Type the clearance',
          text: 'Type `120` in **Clearance (µm)**: a hardstop stands on the substrate, so the metal of the chip below is opened around it, a square of this side. `0` would leave the metal there.',
          target: CLEARANCE,
          placement: 'left',
          done: { value: { sel: CLEARANCE, equals: '120' } },
          do: [{ fill: CLEARANCE, value: '120' }],
        },
        {
          id: 'hardstop-one',
          title: 'Click One at a time again',
          text: 'Click **One at a time**.',
          target: placeButton('One at a time'),
          placement: 'left',
          done: { attr: flat(placeButton('One at a time'), { name: 'aria-pressed', equals: 'true' }) },
          do: [{ click: placeButton('One at a time') }],
        },
        {
          id: 'put-hardstop',
          title: 'Put a hardstop down',
          text: 'Click on the chip somewhere else. A square hardstop appears and the counts say "1 hardstops".',
          target: CANVAS,
          placement: 'auto',
          done: { text: { sel: COUNTS, includes: '1 hardstops' } },
          do: [{ click: SVG, at: [0.4, 0.62] }],
        },
        {
          id: 'stop',
          title: 'Stop placing',
          text: 'Press [[Esc]] (or click **One at a time** again). The canvas is back to normal editing.',
          target: placeButton('One at a time'),
          placement: 'left',
          done: { attr: flat(placeButton('One at a time'), { name: 'aria-pressed', equals: 'false' }) },
          do: [{ press: 'Escape' }],
        },
        {
          id: 'grids',
          title: 'Many at once',
          text: '**Grid in an area** fills a rectangle you drag on the canvas, and **Grid over the chip** fills where the two chips overlap, with the **Center spacing**, **Distance from edge** and **Gap to structures** below. Those start empty too, and both buttons stay grayed out until you type them. Points that break the bump rules or sit on a structure are left out, and the banner counts them.',
          target: '[aria-label="How to place them"]',
          placement: 'left',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'Nothing is put down where I click',
          fix: 'The click is in a corner zone or too near another bump. The banner says which: "No bumps in the … µm corner zones of a chip: …" or "Bumps keep at least … µm apart, edge to edge: …" (25 µm in the example profile). Click a little further away.',
        },
        {
          problem: 'The Indium bump and Hardstop buttons are grayed out',
          fix: 'They need a stack of two chips or more. Make one first: [Make your design a flip-chip stack](tutorial:start-flip-chip-stack).',
        },
        {
          problem: 'One at a time or the grid buttons are grayed out',
          fix: 'A size they need is not set yet. The line under the buttons names it ("To place one, set the …; for a grid also the …"), and its box is marked **set**. Nothing is filled in for you.',
        },
        {
          problem: 'The build says the bumps have no UBM square, or the hardstops no clearance',
          fix: 'Type **UBM square (µm)** with **Indium bump** chosen, or **Clearance (µm)** with **Hardstop** chosen, or define the IndiumBump or HardStop shape.',
        },
        {
          problem: 'The Center spacing box will not take my number',
          fix: 'A bump grid\'s spacing is at least the diameter plus the minimum bump spacing of the foundry profile (25 µm in the example profile); the line under the box says the least value.',
        },
        {
          problem: 'Some bumps are drawn in red and the panel says they break the bump rules',
          fix: 'They come from a design where the bump rules were not met. Click **Select them** in the warning and move or delete them; the app never changes them by itself.',
        },
        {
          problem: 'How do I remove bumps',
          fix: 'Select them on the canvas (click, Ctrl or Shift click, or drag a box with Ctrl or Shift held) and press [[Delete]], or click **Delete** in the **Selected** bar at the top of the panel.',
        },
      ],
      tips: ['With two bumps or more selected, **Merge underbumps** makes one underbump rectangle around them; **Unmerge** splits it again.'],
    },

    // ------------------------------------------------------------------------------------------ 4
    {
      id: 'view-stack-in-3d-and-simulate',
      title: 'Look at the stack in 3D and send it to Simulate',
      summary: 'Open the 3D view of the whole assembly, look from a side, hide a chip, then load the whole stack in Simulate with Send stack to Simulate.',
      level: 'intermediate',
      minutes: 5,
      prerequisites: ['place-bumps-and-hardstops'],
      related: ['send-design-to-simulate', 'start-flip-chip-stack'],
      setup: ['chip-flip-stack-fixtures'],
      requires: [needStack],
      keywords: ['3d', '3d view', 'three dimensional', 'stack view', 'height stretch', 'opacity', 'isometric', 'section', 'cut', 'send stack to simulate', 'whole stack', 'simulate stack'],
      questions: [
        'how do I see my flip chip in 3D',
        'the gap between the chips is too thin to see',
        'how do I hide the top chip in the 3D view',
        'how do I simulate both chips together',
        'Send to Simulate only loaded one chip',
        'how do I get back from the 3D view to the drawing',
      ],
      overview:
        'The 3D view shows every chip as a translucent slab with its metal on its patterned face, and the bumps and hardstops between them, so you can check that the chips face the right way and the bumps land where they should. **Send stack to Simulate** saves a script for each chip plus a stack script, and loads the whole assembly in Simulate as one design: every chip at its height, the bumps between them.',
      steps: [
        {
          id: 'built',
          title: 'Wait for the build',
          text: 'The line under the canvas says "N components, M shapes" once the chips are built. The 3D view needs a built design.',
          route: DESIGN,
          target: STATUS,
          placement: 'top',
          done: { text: { sel: STATUS, matches: '\\d+ components,' } },
          do: [{ wait: 1000 }],
        },
        {
          id: 'open-3d',
          title: 'Click 3D view',
          text: 'Click **3D view** at the right of the chip tabs. The canvas is replaced by the whole stack in 3D. Drag to turn it, right-drag or Shift-drag to pan, and use the wheel to zoom.',
          target: VIEW_3D,
          placement: 'bottom',
          done: { appear: SCENE_3D },
          do: [{ click: VIEW_3D }],
        },
        {
          id: 'front',
          title: 'Look from the front',
          text: 'Click **Front**. You look along the chips: the carrier at the bottom, the flip chip above it and the bumps in the gap. **Isometric**, **Top**, **Bottom**, **Back**, **Left** and **Right** look from the other sides, and the last button frames the whole stack.',
          target: view3d('Front'),
          placement: 'bottom',
          done: { click: true },
          do: [{ click: view3d('Front') }],
        },
        {
          id: 'toolbar',
          title: 'Stretch the heights',
          text: 'The gaps are a few micrometers under chips hundreds of micrometers thick. **Height** stretches the gaps, the metal and the bumps (only in the view) so you can see them; **Chip opacity** makes the chips clearer. The ticks hide the **Substrates**, the **Metal** or the **Bumps and hardstops**, and the gap between the chips can be typed here too.',
          target: '[aria-label="3D view"]',
          placement: 'bottom',
          done: { next: true },
          detail: 'The **Section** buttons (**Cut x**, **Cut y**, **Cut z**) cut the assembly with a plane you slide through it, to look inside.',
        },
        {
          id: 'hide-chip',
          title: 'Hide the flip chip',
          text: 'Untick **Level 2** in the list of chips: the flip chip disappears and you see the carrier\'s metal and the bumps standing on it.',
          target: '[aria-label^="Show Level 2"]',
          placement: 'bottom',
          done: { checked: { sel: '[aria-label^="Show Level 2"]', is: false } },
          do: [{ uncheck: '[aria-label^="Show Level 2"]' }],
        },
        {
          id: 'isometric',
          title: 'Back to the isometric view',
          text: 'Tick **Level 2** again and click **Isometric**.',
          target: view3d('Isometric'),
          placement: 'bottom',
          done: { click: true },
          do: [{ check: '[aria-label^="Show Level 2"]' }, { click: view3d('Isometric') }],
        },
        {
          id: 'close-3d',
          title: 'Back to the drawing',
          text: 'Click **3D view** again (or a chip tab) to return to the canvas.',
          target: VIEW_3D,
          placement: 'bottom',
          done: { gone: SCENE_3D },
          do: [{ click: VIEW_3D }],
        },
        {
          id: 'send',
          title: 'Click Send stack to Simulate',
          text: 'For a stack the blue button is called **Send stack to Simulate**. It saves the design (one script per chip, such as `tutorial_chip_chip1.py`, and the stack script `tutorial_chip.py`) and loads the whole stack on the Simulate page. The first time it asks where to save, like **Save**.',
          target: SEND,
          placement: 'bottom',
          done: { route: '/simulate' },
          do: [{ click: SEND }, { wait: 45000 }],
          hint: 'Loading runs every chip\'s script: wait until the Simulate page opens.',
        },
        {
          id: 'loaded',
          title: 'The stack is loaded',
          text: 'On **Simulate** the toolbar names the stack script. The viewer\'s Display panel lists the chips with a tick and an **Only** button each, and the **Model & GDS** settings get a **Chip stack** table with every chip\'s height.',
          target: '.toolbar-status',
          placement: 'bottom',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'The 3D view says "Nothing to show yet"',
          fix: 'The chips are built a moment after a component is placed. Wait until the line under the canvas says "N components, M shapes", or place a component.',
        },
        {
          problem: 'The 3D view is blank',
          fix: 'The 3D view needs WebGL in the browser. Turn on hardware acceleration in the browser settings, or use another browser.',
        },
        {
          problem: 'I cannot see the bumps in 3D',
          fix: 'They are a few micrometers high. Drag **Height** to the right, lower **Chip opacity**, and make sure **Bumps and hardstops** is ticked.',
        },
        {
          problem: 'Simulate shows only one chip',
          fix: 'A single chip\'s script (such as `tutorial_chip_chip1.py`) was loaded. Simulate then shows a banner with **Load the whole stack**; or send again from Design with **Send stack to Simulate**.',
        },
        {
          problem: 'It says "Simulate could not load the script: …"',
          fix: 'One of the chips\' scripts failed to run; the message names it. Fix the build error on that chip (its tab shows it) and send again.',
        },
      ],
    },

    // ------------------------------------------------------------------------------------------ 5
    {
      id: 'design-from-targets-squadds',
      title: 'Find a qubit and resonator layout from target parameters (SQuADDS)',
      summary: 'Type the qubit frequency, anharmonicity, resonator frequency, linewidth and coupling you want, compare the closest simulated designs and place one.',
      level: 'intermediate',
      minutes: 5,
      prerequisites: ['add-components-from-library'],
      related: ['size-resonator-from-frequency', 'connect-pins-on-canvas'],
      setup: ['chip-squadds'],
      keywords: ['squadds', 'from targets', 'target parameters', 'hamiltonian', 'qubit frequency', 'anharmonicity', 'kappa', 'linewidth', 'coupling', 'g', 'transmoncross', 'coupledlinetee', 'readout resonator', 'database', 'hugging face', 'interpolated', 'lj', 'junction inductance'],
      questions: [
        'I know the qubit frequency I want but not the geometry',
        'how do I get a layout for a 5 GHz qubit with 200 MHz anharmonicity',
        'what does the From targets button do',
        'it says the SQuADDS database is not on this computer yet',
        'what is the interpolated design',
        'where do I set the junction inductance SQuADDS gives',
        'how do I resize my existing TransmonCross to new targets',
      ],
      overview:
        'SQuADDS is a database of simulated TransmonCross qubits and quarter-wave resonators with their Hamiltonian parameters. **From targets** asks for the parameters you want and lists the closest simulated designs, plus one SQuADDS interpolates onto your targets, then places the chosen one as Qiskit Metal components: the qubit, a coupled-line tee and the meandered resonator between them. The database (about 12 MB) is downloaded once, when you ask for it.',
      steps: [
        {
          id: 'open',
          title: 'Click From targets',
          text: 'At the top of the component library, under the search box, click **From targets**. The **Design from targets** dialog opens.',
          route: DESIGN,
          target: SQUADDS,
          placement: 'right',
          done: { appear: SQ_DIALOG },
          do: [{ click: SQUADDS }],
          detail: 'The first time, the dialog says the database is not on this computer yet, with its size and the folder it goes to: click **Download the database** and wait for the progress bar. After that, opening the dialog starts SQuADDS in the background ("Starting SQuADDS and reading the database (15-30 s the first time)…").',
        },
        {
          id: 'system',
          title: 'Choose the system',
          text: '**Qubit + quarter-wave resonator** (chosen) asks for all five targets; **Qubit only** for the qubit frequency and anharmonicity; **Quarter-wave resonator only** for the resonator frequency and linewidth.',
          target: '[aria-label="System"]',
          placement: 'bottom',
          done: { next: true },
        },
        {
          id: 'target',
          title: 'Type your targets',
          text: 'Each box is a target in its unit: **Qubit frequency (GHz)**, **Anharmonicity (MHz)**, **Resonator frequency (GHz)**, **Resonator linewidth (kHz)** and **Qubit-resonator coupling (MHz)**. Type `4.2` in **Qubit frequency (GHz)**.',
          target: QUBIT_F,
          placement: 'bottom',
          done: { value: { sel: QUBIT_F, equals: '4.2' } },
          do: [{ fill: QUBIT_F, value: '4.2' }],
        },
        {
          id: 'how-many',
          title: 'How many designs',
          text: '**Designs** is how many of the closest designs to list (1 to 50). Type `2`. **Distance** chooses how closeness is measured: Euclidean, Manhattan or Chebyshev.',
          target: NUM_DESIGNS,
          placement: 'bottom',
          done: { value: { sel: NUM_DESIGNS, equals: '2' } },
          do: [{ fill: NUM_DESIGNS, value: '2' }],
        },
        {
          id: 'find',
          title: 'Click Find designs',
          text: 'Click **Find designs**. After a second the table **Closest designs** appears.',
          target: { sel: `${SQ_DIALOG} button`, text: 'Find designs' },
          placement: 'bottom',
          done: { appear: SQ_TABLE },
          do: [{ click: { sel: `${SQ_DIALOG} button`, text: 'Find designs' } }],
        },
        {
          id: 'table',
          title: 'Read the table',
          text: 'The first row, **Interpolated**, is the closest design scaled onto your targets by SQuADDS (not simulated itself). Then come the simulated designs, each named by its row in the database (such as `#16535`), with each value with its error against your target, the junction inductance **L_j (nH)** and the key sizes.',
          target: SQ_TABLE,
          placement: 'top',
          done: { next: true },
          detail: 'A target outside the database\'s range is flagged above the table with the range, because the closest designs may then be far from it. **Options of the chosen design** unfolds every option of the chosen row.',
        },
        {
          id: 'choose',
          title: 'Choose a simulated design',
          text: 'Click the round button of design **#16535** to choose it instead of the interpolated one.',
          target: '[aria-label="Choose design 16535"]',
          placement: 'right',
          done: { checked: { sel: '[aria-label="Choose design 16535"]', is: true } },
          do: [{ click: '[aria-label="Choose design 16535"]' }],
        },
        {
          id: 'add',
          title: 'Click Add to the design',
          text: 'Click **Add to the design**. The dialog closes and a TransmonCross **Q1**, a CoupledLineTee **CLT1** and a meandered route between them are placed, as SQuADDS simulated them.',
          target: { sel: `${SQ_DIALOG} .gdsi-foot button`, text: 'Add to the design' },
          placement: 'top',
          done: { gone: SQ_DIALOG },
          do: [{ click: { sel: `${SQ_DIALOG} .gdsi-foot button`, text: 'Add to the design' } }],
          detail: 'From a design made with another engine the button says **Start a Qiskit Metal design with it** (SQuADDS designs are Qiskit Metal components). With a TransmonCross or CoupledLineTee selected, **Apply to** (followed by its name, such as **Apply to Q1**) sets the chosen design\'s sizes on it instead.',
        },
        {
          id: 'notes',
          title: 'Read the notes',
          text: 'The banner starts with "SQuADDS:" and says the junction inductance the design needs (TransmonCross has no option for it: set it on the junction in Simulate) and how the route length was made.',
          target: NOTICE,
          placement: 'bottom',
          done: { next: true },
        },
        {
          id: 'components',
          title: 'The new components',
          text: 'The **Components** list has **Q1** and **CLT1**, and **Connections** the route. The coupler\'s feedline ends are left open: connect them to the rest of your chip.',
          target: INSTANCES,
          placement: 'left',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'It says the SQuADDS database is not on this computer yet',
          fix: 'Click **Download the database** in the dialog. It is downloaded once from the Hugging Face Hub into the app\'s `user_data/squadds` folder; nothing is downloaded until you click.',
        },
        {
          problem: 'The download failed',
          fix: 'The dialog says why ("The download failed: …"). Check the internet connection and click **Download the database** again.',
        },
        {
          problem: 'Find designs takes long the first time',
          fix: 'SQuADDS starts and reads the database first ("Starting SQuADDS and reading the database (15-30 s the first time)…"). Later queries take about a second.',
        },
        {
          problem: 'My target is outside the database\'s range',
          fix: 'The warning above the table gives the range. The closest designs may be far from your target: compare their errors before you place one.',
        },
        {
          problem: 'Where is the junction inductance set',
          fix: 'TransmonCross has no option for it. Read L_j in the banner (or the table) and set it on the junction in Simulate.',
        },
        {
          problem: 'The button says Start a Qiskit Metal design with it',
          fix: 'The design open uses another engine. SQuADDS designs are Qiskit Metal components, so the button starts a new Qiskit Metal design (it asks first when the design has components).',
        },
      ],
      tips: [
        'The Schematic page (scqubits engine) has a **Find a layout (SQuADDS)** link on a transmon\'s spectrum that opens this dialog with its frequency and anharmonicity filled in.',
        'Only quarter-wave resonators on a CoupledLineTee and TransmonCross qubits are offered.',
      ],
    },

    // ------------------------------------------------------------------------------------------ 6
    {
      id: 'check-ground-and-fix',
      title: 'Check the ground plane and fix what it finds',
      summary: 'Run Check ground, find a sliver of ground on the canvas, preview a fix and apply it as a ground patch.',
      level: 'intermediate',
      minutes: 4,
      prerequisites: ['add-components-from-library'],
      related: ['run-drc-and-fix-violations', 'round-ground-corners'],
      setup: ['chip-ground-sliver'],
      requires: [needBuilt('Place a component first: **Check ground** is grayed out until the layout is built. See [Find and add components](tutorial:add-components-from-library).')],
      keywords: ['check ground', 'ground plane', 'sliver', 'narrow metal', 'narrow gap', 'acute corner', 'fillet cusp', 'needle', 'ground patch', 'patch', 'fix', 'mesh problem', 'ground & checks', 'g1', 'g2', 'g5'],
      questions: [
        'my mesh is huge because of a tiny strip of ground',
        'how do I find slivers in the ground plane',
        'what is the difference between Check ground and Run DRC',
        'how do I remove a thin piece of metal between two cutouts',
        'what are the rings on my layout',
        'how do I undo a ground fix',
      ],
      overview:
        '**Check ground** looks at the chip\'s final metal (the ground plane after every cut-out, with the traces and pads in it) for glitches no foundry rule is written for but that change a simulation: metal or gaps narrower than 1 µm, acute corners, and corners left sharp in ground fillet regions. It works whatever the foundry, needs no rule deck, and fixes nothing until you press a fix.',
      steps: [
        {
          id: 'check',
          title: 'Click Check ground',
          text: 'In the top bar, next to **Run DRC**, click **Check ground**. The right side switches to the **Ground & checks** tab and the **DRC** box says "Checking…", then the answer.',
          route: DESIGN,
          target: CHECK_GROUND,
          placement: 'bottom',
          done: { text: { sel: DRC_SUMMARY, matches: 'error|Clean' } },
          do: [{ click: CHECK_GROUND }, { wait: 1500 }],
          hint: 'The button is grayed out until the line under the canvas says "N components, M shapes".',
        },
        {
          id: 'summary',
          title: 'Read the result',
          text: 'The summary says "1 error". Under it the rule **Narrow metal** lists one finding, "metal 497 nm wide (at least 1 um)": the strip of ground left between the two launchpads\' cut-outs.',
          target: DRC_PANEL,
          placement: 'left',
          done: { next: true },
          detail: 'The rules are G1 narrow metal, G2 narrow gap, G3 fillet cusp, G4 sharp corner left in a fillet region, G5 acute corner and G6 needle in the ground outline. Specks under 10 nm (polygon resolution) are listed apart under **Below 10 nm**. Everything within 4 µm of a junction is left out, because its leads are meant to be narrow.',
        },
        {
          id: 'show',
          title: 'Show on canvas',
          text: '**Show on canvas** draws each finding as a ring on the canvas; untick it to hide the rings (the findings stay listed). The legend says what the colors mean.',
          target: '.drc-ground-view',
          placement: 'left',
          done: { next: true },
        },
        {
          id: 'focus',
          title: 'Click the finding',
          text: 'Click the finding in the list. The canvas zooms to it and a larger ring marks it.',
          target: FINDING,
          placement: 'left',
          done: { appear: '.lc-drc.focus' },
          do: [{ click: FINDING }],
        },
        {
          id: 'preview',
          title: 'Preview the fix',
          text: 'Under the finding, click **Remove sliver**. Nothing changes yet: the canvas shows what would be cut out of the ground (orange; green would be a fill), and **Apply** and **Cancel** appear.',
          target: fixButton('Remove sliver'),
          placement: 'left',
          done: { appear: fixButton('Apply') },
          do: [{ click: fixButton('Remove sliver') }],
        },
        {
          id: 'apply',
          title: 'Apply it',
          text: 'Click **Apply**. The fix becomes a ground patch, part of the design: a box **Ground patches** lists it as **GP1**, and the check runs again after the build.',
          target: fixButton('Apply'),
          placement: 'left',
          done: { all: [{ appear: PATCHES }, { text: { sel: DRC_SUMMARY, includes: 'Clean' } }] },
          do: [{ click: fixButton('Apply') }],
        },
        {
          id: 'rechecked',
          title: 'Checked again',
          text: 'After the build the check runs by itself: "Clean: 6 rules checked". The strip is gone, and the same cut also rounded the tip it would otherwise have left where it ends on the taper of the launchpad, so no new finding appears.',
          target: DRC_SUMMARY,
          placement: 'left',
          done: { next: true },
          detail: 'A fix changes the ground, and the next check looks at the ground as it is now, so a fix can leave a smaller finding of its own (an acute corner, for example). Repeat until the summary is clean.',
        },
        {
          id: 'patches',
          title: 'The ground patches',
          text: 'Each patch is in the design\'s script, the GDS and Simulate until you remove it. Click a patch to see it on the canvas; its bin (or **Undo**) takes it away again. **View** > **Ground edits** in the canvas toolbar outlines the patches.',
          target: PATCHES,
          placement: 'left',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'Check ground is grayed out',
          fix: 'It needs a built layout: wait until the line under the canvas says "N components, M shapes" (not "Building…" or an error).',
        },
        {
          problem: 'A finding has no fix button',
          fix: 'A fix only cuts away ground or fills a gap in it. A finding inside a component\'s own metal gets no cut; its note says why. Change the component instead.',
        },
        {
          problem: 'The rings on the canvas are in my way',
          fix: 'Untick **Show on canvas** in the DRC box; the findings stay listed.',
        },
        {
          problem: 'I applied a fix by mistake',
          fix: 'Click **Undo** ([[Ctrl+Z]]), or click the bin of the patch under **Ground patches**.',
        },
        {
          problem: 'The result disappeared',
          fix: 'Any change to the layout drops the old result, because its rings would no longer be where the problems are. Click **Check ground** again.',
        },
      ],
      tips: ['**Run DRC** checks the foundry\'s rules; **Check ground** checks the ground geometry for simulation. Both answer in the same DRC box of the **Ground & checks** tab.'],
    },

    // ------------------------------------------------------------------------------------------ 7
    {
      id: 'round-ground-corners',
      title: 'Round corners of the ground plane (ground fillets)',
      summary: 'On a chip of a stack, pick corners of the ground with Pick corners, round them to a radius, and edit or remove each rounded corner.',
      level: 'advanced',
      minutes: 4,
      prerequisites: ['start-flip-chip-stack'],
      related: ['check-ground-and-fix', 'place-bumps-and-hardstops'],
      setup: ['chip-flip-stack'],
      requires: [needStack],
      keywords: ['ground fillet', 'fillet', 'round corner', 'rounded corners', 'radius', 'pick corners', 'cut-out corners', 'pocket corners', 'ground edits', 'sharp corner'],
      questions: [
        'how do I round the corners of the cutouts in the ground',
        'I want rounded corners on my ground plane',
        'where is Ground fillets',
        'how do I change the radius of one rounded corner',
        'the Ground fillets box is missing',
        'how do I see which corners were rounded',
      ],
      overview:
        'Ground fillets round corners of a chip\'s ground plane where cut-outs meet or end, the corners of pockets and acute tips, as the etched chip has them. You pick the corners on the canvas; each picked corner becomes its own entry with its own radius. Gaps and slots narrower than twice the radius are left as they are. Ground fillets are a tool of chip stacks: the box is there when the design has two chips or more.',
      steps: [
        {
          id: 'ground-tab',
          title: 'Open Ground & checks',
          text: 'On the right, click **Ground & checks**. For a stack it starts with **Ground fillets** for the chip shown on the canvas.',
          route: DESIGN,
          target: SIDE_GROUND,
          placement: 'left',
          done: { appear: FILLETS },
          do: [{ click: SIDE_GROUND }],
        },
        {
          id: 'radius',
          title: 'The radius',
          text: '**r** is the radius the picked corners get, in µm (5 by default, at most 100). The corners offered depend on it: a corner in a gap narrower than twice the radius cannot be rounded.',
          target: FILLET_RADIUS,
          placement: 'left',
          done: { next: true },
        },
        {
          id: 'pick',
          title: 'Click Pick corners',
          text: 'Click **Pick corners**. The app finds the corners of the chip\'s ground that can be rounded at this radius and draws a diamond on each.',
          target: PICK_CORNERS,
          placement: 'left',
          done: { appear: CORNER_PICK },
          do: [{ click: PICK_CORNERS }],
        },
        {
          id: 'found',
          title: 'Wait for the corners',
          text: 'The note says "Finding the corners…", then "N corners can be rounded at 5 µm: click, Shift-click or box."',
          target: CORNER_PICK,
          placement: 'left',
          done: { text: { sel: CORNER_PICK, includes: 'can be rounded' } },
          do: [{ wait: 1000 }],
        },
        {
          id: 'corner',
          title: 'Click a corner',
          text: 'Click a diamond on the canvas, here a corner of the launchpad\'s pocket in the ground. Its wedge is previewed and the button says **Apply to 1 corner**. Shift-click or drag a box to pick more.',
          target: CANVAS,
          placement: 'auto',
          done: { text: { sel: CORNER_PICK, includes: 'Apply to 1 corner' } },
          do: [{ click: ['[data-corner="-0.26000,-0.09800"]', '[data-corner]'] }],
          clip: true,
        },
        {
          id: 'apply',
          title: 'Apply',
          text: 'Click **Apply to 1 corner**. The corner gets an entry in the list with its position and radius, and the banner says "1 corner rounded to 5 µm".',
          target: APPLY_CORNERS,
          placement: 'left',
          done: { appear: '.lgf-list' },
          do: [{ click: APPLY_CORNERS }],
        },
        {
          id: 'stop',
          title: 'Stop picking',
          text: 'Click **Pick corners** again (or press [[Esc]]) to hide the diamonds.',
          target: PICK_CORNERS,
          placement: 'left',
          done: { gone: CORNER_PICK },
          do: [{ click: PICK_CORNERS }],
        },
        {
          id: 'list',
          title: 'Each corner on its own',
          text: 'Each rounded corner has its own **r** box (type another radius and press [[Enter]]) and a bin to remove it. The line under the list counts what the build rounded: "N rounded (cut, filled)".',
          target: '.lgf-list',
          placement: 'left',
          done: { next: true },
        },
        {
          id: 'marks',
          title: 'Mark them on the canvas',
          text: 'Tick **on canvas** under the list: every rounded corner (and every ground patch) is marked in teal. Click a mark to pick its entry here.',
          target: '[aria-label="Show ground edits on the canvas"]',
          placement: 'left',
          done: { checked: { sel: '[aria-label="Show ground edits on the canvas"]', is: true } },
          do: [{ check: '[aria-label="Show ground edits on the canvas"]' }],
        },
      ],
      troubleshooting: [
        {
          problem: 'There is no Ground fillets box',
          fix: 'Ground fillets are offered for a stack of chips. Make the design a stack first: [Make your design a flip-chip stack](tutorial:start-flip-chip-stack).',
        },
        {
          problem: 'Pick corners shows no diamonds',
          fix: 'No corner in view can be rounded at this radius. Lower **r**, zoom out to see more of the chip, or wait until the build has finished.',
        },
        {
          problem: 'A corner I want is not offered',
          fix: 'A gap or slot narrower than twice the radius cannot be rounded and is left as it is. Use a smaller radius for that corner.',
        },
        {
          problem: 'The list says "None rounded yet (build to see)"',
          fix: 'The rounding is made by the build. Wait for the build to finish; the count then says how many corners were cut and filled.',
        },
      ],
      tips: ['**Check ground** finds corners left sharp in a fillet region (G4) and offers **Round corner** as a fix, which adds a ground fillet at that corner.'],
    },

    // ------------------------------------------------------------------------------------------ 8
    {
      id: 'add-flux-holes',
      title: 'Add flux holes to the ground plane',
      summary: 'Set the size and shape of the flux holes, then put them in a chip\'s ground plane one at a time or as a grid over an area dragged on the canvas.',
      level: 'intermediate',
      minutes: 3,
      prerequisites: ['add-components-from-library'],
      related: ['place-bumps-and-hardstops', 'check-ground-and-fix'],
      setup: ['chip-single-launchpad'],
      keywords: ['flux hole', 'flux holes', 'flux trapping', 'vortex', 'vortices', 'holes in ground', 'cheese', 'perforated ground', 'grid of holes', 'ground plane'],
      questions: [
        'how do I perforate the ground plane',
        'I want holes in the ground to trap vortices',
        'how do I make a grid of small square holes',
        'where do I set the size and spacing of flux holes',
        'how do I delete many flux holes at once',
        'my flux holes do not appear near the trace',
        'why can I not place a flux hole',
      ],
      overview:
        'Flux holes are small openings in the ground plane that pin magnetic vortices away from the circuit. They are cut into the ground plane of the chip shown (layer 1), on a single chip or on any chip of a stack. Grid points on or near a structure are left out, so build first and the holes keep clear of the traces.',
      steps: [
        {
          id: 'chip-tab',
          title: 'Open the Chip tab',
          text: 'On the right, click **Chip**. Under the stack choice, **Flux holes** has the fields for new holes and the ways to place them.',
          route: DESIGN,
          target: SIDE_CHIP,
          placement: 'left',
          done: { appear: FIXTURES },
          do: [{ click: SIDE_CHIP }],
        },
        {
          id: 'shape',
          title: 'Choose the shape',
          text: 'In **Shape** choose **square**. The size, the shape and the grid boxes start empty: the holes are yours to size. **In** names the chip they go in.',
          target: SHAPE_NEW,
          placement: 'left',
          done: { value: { sel: SHAPE_NEW, equals: 'square' } },
          do: [{ select: SHAPE_NEW, value: 'square' }],
        },
        {
          id: 'size',
          title: 'Type the side',
          text: 'Type `6` in **Side (µm)**. **One at a time** is grayed out until the size and the shape are set.',
          target: SIZE_NEW,
          placement: 'left',
          done: { value: { sel: SIZE_NEW, equals: '6' } },
          do: [{ fill: SIZE_NEW, value: '6' }],
        },
        {
          id: 'one',
          title: 'Click One at a time',
          text: 'Click **One at a time**. The pointer becomes a crosshair with a ghost of the hole.',
          target: placeButton('One at a time'),
          placement: 'left',
          done: { attr: flat(placeButton('One at a time'), { name: 'aria-pressed', equals: 'true' }) },
          do: [{ click: placeButton('One at a time') }],
        },
        {
          id: 'put-one',
          title: 'Click on the chip',
          text: 'Click on the chip. A hole is put down and selected, and the counts say "1 flux holes".',
          target: CANVAS,
          placement: 'auto',
          done: { text: { sel: COUNTS, includes: '1 flux holes' } },
          do: [{ click: SVG, at: [0.62, 0.4] }],
        },
        {
          id: 'grid-sizes',
          title: 'Type the grid',
          text: 'A grid also needs **Center spacing x (µm)** and **y**, **Distance from edge (µm)** and **Gap to structures (µm)**. Type `40`, `40`, `60` and `15`.',
          target: PITCH_X,
          placement: 'left',
          done: { value: { sel: GAP_STRUCT, equals: '15' } },
          do: [{ fill: PITCH_X, value: '40' }, { fill: PITCH_Y, value: '40' }, { fill: EDGE, value: '60' }, { fill: GAP_STRUCT, value: '15' }],
        },
        {
          id: 'area',
          title: 'Click Grid in an area',
          text: 'Click **Grid in an area**, no longer grayed out.',
          target: placeButton('Grid in an area'),
          placement: 'left',
          done: { attr: flat(placeButton('Grid in an area'), { name: 'aria-pressed', equals: 'true' }) },
          do: [{ click: placeButton('Grid in an area') }],
        },
        {
          id: 'drag',
          title: 'Drag a rectangle',
          text: 'Drag a rectangle on the chip. A grid of holes fills it and the banner says how many were placed and how many grid points were left out.',
          target: CANVAS,
          placement: 'auto',
          done: { text: { sel: NOTICE, includes: 'placed' } },
          do: [{ drag: SVG, from: [0.6, 0.55], to: [0.68, 0.65] }],
          clip: true,
        },
        {
          id: 'stop',
          title: 'Stop placing',
          text: 'Press [[Esc]]. The new holes stay selected: **Delete** in the **Selected** bar at the top of the panel (or the [[Delete]] key) would remove them.',
          target: placeButton('Grid in an area'),
          placement: 'left',
          done: { attr: flat(placeButton('Grid in an area'), { name: 'aria-pressed', equals: 'false' }) },
          do: [{ press: 'Escape' }],
        },
        {
          id: 'counts',
          title: 'The count',
          text: 'The counts line says how many flux holes the chip has. **Grid over the chip** fills the whole ground plane at once: at a 40 µm spacing that is many thousands of holes on a 6 x 6 mm chip.',
          target: COUNTS,
          placement: 'left',
          done: { next: true },
        },
      ],
      troubleshooting: [
        {
          problem: 'The grid left holes out near my traces',
          fix: 'Grid points on or near a structure are left out, keeping **Gap to structures (µm)** clear. That is on purpose: holes in a trace or its gap would change the circuit.',
        },
        {
          problem: 'Holes went over a component I added later',
          fix: 'Holes are kept clear of what was built when they were placed. Select the ones in the way (Ctrl or Shift click, or a box with Ctrl or Shift held) and press [[Delete]], then place them again.',
        },
        {
          problem: 'The page got slow after Grid over the chip',
          fix: 'A whole chip at a small spacing is many thousands of holes. Click **Undo**, set a larger **Center spacing**, or fill only the areas you need with **Grid in an area**.',
        },
        {
          problem: 'How do I change one hole',
          fix: 'Click it on the canvas: **Properties of F1** (its id) in the panel has its **x (mm)**, **y (mm)**, size and **Shape**.',
        },
        {
          problem: 'It says "No room for more"',
          fix: 'Every grid point in the area is taken, off the chip or too near a structure. Drag a different area or lower the spacing.',
        },
        {
          problem: 'One at a time or Grid in an area is grayed out',
          fix: 'The holes have no built-in size: set **Shape** and **Side (µm)** (or **Diameter (µm)**), and for a grid also the spacing, the distance from edge and the gap to structures. The line under the buttons names what is missing.',
        },
      ],
    },

    // ------------------------------------------------------------------------------------------ 9
    {
      id: 'set-etch-bias',
      title: 'Account for the etch with an etch bias',
      summary: 'Type an etch bias in µm in the top bar: every metal edge is taken back by that much, on the canvas, in the DRC and in the script sent to Simulate.',
      level: 'beginner',
      minutes: 2,
      prerequisites: ['add-components-from-library'],
      related: ['send-design-to-simulate', 'check-ground-and-fix'],
      setup: ['chip-single-launchpad'],
      keywords: ['etch bias', 'etch', 'undercut', 'over-etch', 'bias', 'trace narrower', 'gap wider', 'fabrication', 'shrink metal', 'process bias'],
      questions: [
        'my fabricated lines are narrower than drawn',
        'how do I simulate the geometry after etching',
        'where do I enter the over-etch of my process',
        'does the etch bias change my GDS',
        'my trace vanished after I set the etch bias',
      ],
      overview:
        'Etching takes metal back from every edge, so a trace comes out narrower and a gap wider than drawn. The etch bias is one number for the whole chip (every chip of a stack): each edge of the metal is moved in by that distance, perpendicular to itself. It applies to what the canvas shows, to the DRC and to the script sent to Simulate, so a simulation sees the geometry that is etched.',
      steps: [
        {
          id: 'field',
          title: 'Type the bias',
          text: 'In the top bar, next to the chip size, type `0.3` in **Etch bias (µm)**. Empty means no bias.',
          route: DESIGN,
          target: ETCH,
          placement: 'bottom',
          done: { value: { sel: ETCH, equals: '0.3' } },
          do: [{ fill: ETCH, value: '0.3' }],
        },
        {
          id: 'rebuilt',
          title: 'The layout is rebuilt',
          text: 'The canvas is built again with the bias: a trace is 0.6 µm narrower and its gaps 0.6 µm wider (twice the bias), and the cut-outs of the ground plane grow, except along the chip\'s own edge.',
          target: CANVAS,
          placement: 'auto',
          done: { next: true },
          detail: 'A straight edge moves in by the bias and a curved edge is pulled in along its normal, so a circle of radius 5 µm comes out 4.7 µm with a bias of 0.3 µm. Corners stay sharp. A trace narrower than twice the bias disappears. Helper geometry and junctions are left as drawn.',
        },
        {
          id: 'saved',
          title: 'It goes with the design',
          text: 'The bias is saved with the design and written into the script that **Send to Simulate** loads, so Simulate builds the etched geometry. Run **Run DRC** or **Check ground** again after changing it.',
          target: SEND,
          placement: 'bottom',
          done: { next: true },
        },
        {
          id: 'clear',
          title: 'Remove the bias',
          text: 'Clear the **Etch bias (µm)** box to draw the metal as designed again.',
          target: ETCH,
          placement: 'bottom',
          done: { value: { sel: ETCH, equals: '' } },
          do: [{ fill: ETCH, value: '' }],
        },
      ],
      troubleshooting: [
        {
          problem: 'A thin trace disappeared after I set the bias',
          fix: 'A trace narrower than twice the bias is etched away completely. Lower the bias or widen the trace.',
        },
        {
          problem: 'Simulate still shows the drawn widths',
          fix: 'Simulate changes only when you send again. Click **Send to Simulate** after changing the bias.',
        },
        {
          problem: 'Can I set a different bias for each chip of a stack',
          fix: 'No: the bias is one number for the whole design, every chip of the stack.',
        },
        {
          problem: 'Is the bias the right sign for my process',
          fix: 'The box takes the metal back (a positive number narrows the metal). Type how far each edge moves in, in µm.',
        },
      ],
    },

    // ------------------------------------------------------------------------------------------ 10
    {
      id: 'start-component-from-library',
      title: 'Start your own component from a library component',
      summary: 'In the Component builder, click From library, pick a Qiskit Metal component, and get its drawing, pins and size parameters to change and save as your own.',
      level: 'intermediate',
      minutes: 5,
      prerequisites: ['component-builder-tour'],
      related: ['build-custom-component', 'add-components-from-library'],
      setup: ['adv-metal-empty'],
      keywords: ['from library', 'component builder', 'custom component', 'copy component', 'modify library component', 'start from', 'launchpad', 'variant', 'inherit parameters'],
      questions: [
        'I want a launchpad that is a bit different from the library one',
        'can I edit a library component',
        'how do I copy an existing component into the builder',
        'start my component from a TransmonPocket',
        'which parameters come along from the library component',
        'it says None of its parameters move the drawing in proportion',
      ],
      overview:
        '**From library** starts a new component in the Component builder from one of a library (Qiskit Metal, gdsfactory or gdswell): you get what it draws as your own shapes and its ports as pins. Its size parameters come along as the new component\'s parameters, with the drawing tied to them, so you change the shape, rename or add parameters and save it under a name of your own.',
      steps: [
        {
          id: 'open-builder',
          title: 'Open the Component builder',
          text: 'On the Design page click **Builder** at the top of the component library, under the search box.',
          route: DESIGN,
          target: BUILDER_LINK,
          placement: 'bottom',
          done: { route: '/design/builder' },
          do: [{ click: BUILDER_LINK }],
        },
        {
          id: 'from-library',
          title: 'Click From library',
          text: 'In the builder\'s top bar click **From library**. A panel **Start from a library component** opens.',
          target: FROM_LIBRARY,
          placement: 'bottom',
          done: { appear: LIB_DIALOG },
          do: [{ click: FROM_LIBRARY }],
          hint: 'If the current drawing has unsaved changes, a box asks first.',
        },
        {
          id: 'library',
          title: 'The library',
          text: '**Library** chooses the tool whose library is listed (Qiskit Metal here). The new component is made for the same tool; **Code for** in the top bar changes it later.',
          target: '[aria-label="Library"]',
          placement: 'bottom',
          done: { next: true },
        },
        {
          id: 'search',
          title: 'Search for it',
          text: 'Type `Launchpad` in the search box next to it.',
          target: LIB_SEARCH,
          placement: 'bottom',
          done: { value: { sel: LIB_SEARCH, equals: 'Launchpad' } },
          do: [{ fill: LIB_SEARCH, value: 'Launchpad' }],
        },
        {
          id: 'pick',
          title: 'Pick LaunchpadWirebond',
          text: 'Click **LaunchpadWirebond**. Its parameters appear on the right with their default values: change any of them to start from a different size.',
          target: { sel: `${LIB_DIALOG} li button`, text: 'LaunchpadWirebond', exact: true },
          placement: 'right',
          done: { appear: '[aria-label="Parameters of LaunchpadWirebond"]' },
          do: [{ click: { sel: `${LIB_DIALOG} li button`, text: 'LaunchpadWirebond', exact: true } }],
        },
        {
          id: 'start',
          title: 'Click Start from LaunchpadWirebond',
          text: 'Click **Start from LaunchpadWirebond**. The app builds it a few times, each with one size nudged, to find which corners each parameter moves; that takes a few seconds. The drawing then opens in the builder on the **Parameters** tab.',
          target: { sel: `${LIB_DIALOG} button`, text: 'Start from LaunchpadWirebond' },
          placement: 'top',
          done: { appear: '[aria-label="Parameters from the library"]' },
          do: [{ click: { sel: `${LIB_DIALOG} button`, text: 'Start from LaunchpadWirebond' } }, { wait: 5000 }],
        },
        {
          id: 'inherited',
          title: 'What came along',
          text: 'The note "From Qiskit Metal LaunchpadWirebond" says what became of its parameters; the table lists the ones that came along, each driving the corners it moves. A parameter that does not move the drawing in proportion is left out.',
          target: '[aria-label="Parameters from the library"]',
          placement: 'left',
          done: { next: true },
        },
        {
          id: 'name',
          title: 'Name your component',
          text: 'The **Component name** is `LaunchpadWirebondCustom`. Type `MyLaunchpad` and press [[Enter]].',
          target: COMPONENT_NAME,
          placement: 'bottom',
          done: { value: { sel: COMPONENT_NAME, equals: 'MyLaunchpad' } },
          do: [{ fill: COMPONENT_NAME, value: 'MyLaunchpad' }, { press: 'Enter' }],
        },
        {
          id: 'save',
          title: 'Save it',
          text: 'Click **Save**. The bar says "Saved MyLaunchpad - it is in the Design tab\'s Qiskit Metal library under Custom". The library component itself is unchanged.',
          target: BUILDER_SAVE,
          placement: 'bottom',
          done: { text: { sel: '.layout-saved', includes: 'Custom' } },
          do: [{ click: BUILDER_SAVE }],
        },
      ],
      troubleshooting: [
        {
          problem: 'It says "None of its parameters move the drawing in proportion, so none came along."',
          fix: 'The drawing came along, but no size of the library component scales it simply. Add your own parameters in the **Parameters** tab, or pick a dimension and **Name it** (see [Draw your own component and use it in a design](tutorial:build-custom-component)).',
        },
        {
          problem: 'A qubit came without its connection pads',
          fix: 'Pads come along only when the library component has some. Add one in its **connection_pads** parameter in the From library panel before clicking **Start from**.',
        },
        {
          problem: 'Start from takes long',
          fix: 'The component is built once per size parameter (twice, in fact) to see what each one moves. Wait for the drawing; a component with many parameters takes longer.',
        },
        {
          problem: 'My saved component is not in the Design library',
          fix: 'It is in the library of the tool in **Code for** (Qiskit Metal here), under **Custom**. Choose that engine on the Design page.',
        },
        {
          problem: 'A box asked "Start a new component from the library? Changes since the last save are lost."',
          fix: 'The drawing open has unsaved changes. Click **Cancel** and **Save** it first, or **OK** to drop them.',
        },
      ],
    },
  ],
}
