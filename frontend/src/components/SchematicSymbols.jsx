import { blockPorts, terminalLayout } from '../utils/schematicSymbols.js'

// The symbol drawings, each in its component's own frame with the terminals where utils/schematicSymbols.js puts them.
// They use strokes only, in the current color, so the sheet can recolor a selected or failing component from outside.
// Two-terminal parts have their terminals at x = -40 and x = +40.

const BOX_HALF_WIDTH = 22 // half-width of a multi-terminal box; its pin leads end here

/** The two leads of a two-terminal part: from the left terminal to x = a and from x = b to the right terminal. */
const LEAD_2 = (a, b) => (
  <>
    <line x1={-40} y1={0} x2={a} y2={0} />
    <line x1={b} y1={0} x2={40} y2={0} />
  </>
)

/** The cross that stands for a Josephson junction. */
function Cross({ cx = 0, cy = 0, r = 9 }) {
  return (
    <>
      <line x1={cx - r} y1={cy - r} x2={cx + r} y2={cy + r} />
      <line x1={cx - r} y1={cy + r} x2={cx + r} y2={cy - r} />
    </>
  )
}

/** Keeps text upright and unmirrored however the symbol is turned, by undoing the symbol's own transform at (x, y). */
function Upright({ comp, x, y, children }) {
  return <g transform={`translate(${x} ${y}) scale(${comp.mirror ? -1 : 1} 1) rotate(${-(comp.rotation || 0)})`}>{children}</g>
}

/** A short upright label inside a symbol. */
function Tag({ comp, x = 0, y = 4, anchor = 'middle', children }) {
  return (
    <Upright comp={comp} x={x} y={y}>
      <text textAnchor={anchor} className="sch-pin-num">
        {children}
      </text>
    </Upright>
  )
}

/** A two-terminal part drawn as a filled box between its leads, with `children` inside. */
function Box({ w = 26, h = 22, children }) {
  return (
    <>
      {LEAD_2(-w, w)}
      <rect x={-w} y={-h / 2} width={w * 2} height={h} fill="var(--color-surface)" />
      {children}
    </>
  )
}

/** A junction with a note above it saying which kind it is. */
function NotedJunction({ comp, children }) {
  return (
    <>
      {LEAD_2(-10, 10)}
      <Cross />
      <Tag comp={comp} x={0} y={-13}>
        {children}
      </Tag>
    </>
  )
}

/** A box with a short code inside, for parts that have no conventional symbol. */
function CodeBox({ comp, code, w = 22, h = 20 }) {
  return (
    <Box w={w} h={h}>
      <Tag comp={comp}>{code}</Tag>
    </Box>
  )
}

/** The three shrinking bars of a ground or short, starting at x. */
function Bars({ x }) {
  return (
    <>
      <line x1={x} y1={-9} x2={x} y2={9} />
      <line x1={x + 5} y1={-6} x2={x + 5} y2={6} />
      <line x1={x + 10} y1={-3} x2={x + 10} y2={3} />
    </>
  )
}

/** The delay box (τ) of a one-port delayed termination, with its lead running from the terminal to x1. */
function DelayLine({ comp, x1 = 34 }) {
  return (
    <>
      <line x1={0} y1={0} x2={x1} y2={0} />
      <rect x={8} y={-8} width={24} height={16} fill="var(--color-surface)" />
      <Tag comp={comp} x={20}>
        τ
      </Tag>
    </>
  )
}

/** The leads of a box with terminals down both sides, from each terminal to the box's edge. */
function PinLeads({ terms }) {
  return terms.map((t) => <line key={t.id} x1={t.x} y1={t.y} x2={t.x < 0 ? -BOX_HALF_WIDTH : BOX_HALF_WIDTH} y2={t.y} />)
}

/** Each terminal's number inside the box, next to its lead. */
function PinNumbers({ comp, terms }) {
  return terms.map((t) => (
    <Tag key={t.id} comp={comp} x={t.x < 0 ? -18 : 18} y={t.y + 3} anchor={t.x < 0 ? 'start' : 'end'}>
      {t.id}
    </Tag>
  ))
}

/** A multi-port box sized to its terminals, with a label at the top and an optional second line in the middle. */
function Block({ comp, label, sub }) {
  const terms = terminalLayout(comp.type, comp.params)
  const ys = terms.map((t) => t.y)
  const top = Math.min(...ys) - 10
  const bottom = Math.max(...ys) + 10
  return (
    <>
      <PinLeads terms={terms} />
      <rect x={-BOX_HALF_WIDTH} y={top} width={2 * BOX_HALF_WIDTH} height={bottom - top} fill="var(--color-surface)" />
      <PinNumbers comp={comp} terms={terms} />
      <Tag comp={comp} x={0} y={top + 11}>
        {label}
      </Tag>
      {sub && (
        <Tag comp={comp} x={0} y={(top + bottom) / 2 + 4}>
          {sub}
        </Tag>
      )}
    </>
  )
}

// The abbreviations of scqubits' subsystem blocks.
const BLOCK_ABBR = {
  transmon: 'TM',
  tunable_transmon: 'TT',
  fluxonium: 'FX',
  flux_qubit: 'FQ',
  zeropi: '0π',
  full_zeropi: 'F0π',
  cos2phi: 'C2φ',
  generic_qubit: 'GQ',
  oscillator: 'OSC',
  kerr_oscillator: 'KO',
}

/**
 * An scqubits subsystem block: a lead from the link terminal into a box with the part's abbreviation, marked with a
 * junction cross for a qubit or a wave for an oscillator.
 */
function QubitBlock({ comp }) {
  const osc = comp.type === 'oscillator' || comp.type === 'kerr_oscillator'
  return (
    <>
      <line x1={0} y1={0} x2={10} y2={0} />
      <rect x={10} y={-18} width={54} height={36} rx={4} fill="var(--color-surface)" />
      {osc ? <path d="M16 -9 q4 -7 8 0 t8 0 t8 0 t8 0" fill="none" /> : <Cross cx={20} cy={-9} r={4} />}
      <Tag comp={comp} x={37} y={9}>
        {BLOCK_ABBR[comp.type]}
      </Tag>
    </>
  )
}

const COUPLER_LABEL = { hybrid: '3 dB', quad_hybrid: '90°', hybrid180: '180°', coupler: 'CPL', dual_coupler: '2×CPL' }

const DRAW = {
  resistor: () => (
    <>
      <polyline points="-40,0 -22,0 -17,-8 -9,8 -1,-8 7,8 15,-8 20,0 40,0" fill="none" />
    </>
  ),
  capacitor: () => (
    <>
      {LEAD_2(-4, 4)}
      <line x1={-4} y1={-12} x2={-4} y2={12} />
      <line x1={4} y1={-12} x2={4} y2={12} />
    </>
  ),
  inductor: () => (
    <>
      <line x1={-40} y1={0} x2={-20} y2={0} />
      <path d="M-20 0 a5 7 0 0 1 10 0 a5 7 0 0 1 10 0 a5 7 0 0 1 10 0 a5 7 0 0 1 10 0" fill="none" />
      <line x1={20} y1={0} x2={40} y2={0} />
    </>
  ),
  jj2: ({ comp }) => <NotedJunction comp={comp}>2</NotedJunction>,
  jjn: ({ comp }) => <NotedJunction comp={comp}>{`n=${String(comp.params?.order ?? '3').trim() || '3'}`}</NotedJunction>,
  jjs: ({ comp }) => <NotedJunction comp={comp}>saw</NotedJunction>,
  coupling: ({ comp }) => <CodeBox comp={comp} code="g" w={22} h={20} />,
  circuit: ({ comp }) => (
    <>
      <rect x={-24} y={-14} width={48} height={28} rx={3} fill="var(--color-surface)" />
      <Tag comp={comp}>CIR</Tag>
    </>
  ),
  capacitor_q: ({ comp }) => <CodeBox comp={comp} code="C·Q" />,
  inductor_q: ({ comp }) => <CodeBox comp={comp} code="L·Q" />,
  series_z: ({ comp }) => <CodeBox comp={comp} code="Z" />,
  shunt_y: ({ comp }) => <CodeBox comp={comp} code="Y" />,
  jj: () => (
    <>
      {LEAD_2(-10, 10)}
      <Cross />
    </>
  ),
  squid: () => (
    <>
      <line x1={-40} y1={0} x2={-18} y2={0} />
      <line x1={18} y1={0} x2={40} y2={0} />
      <polyline points="-18,-14 -18,14" fill="none" />
      <polyline points="18,-14 18,14" fill="none" />
      <line x1={-18} y1={-14} x2={-7} y2={-14} />
      <line x1={7} y1={-14} x2={18} y2={-14} />
      <line x1={-18} y1={14} x2={-7} y2={14} />
      <line x1={7} y1={14} x2={18} y2={14} />
      <Cross cx={0} cy={-14} r={7} />
      <Cross cx={0} cy={14} r={7} />
    </>
  ),
  thru: () => (
    <>
      <line x1={-40} y1={0} x2={40} y2={0} />
      <line x1={0} y1={-6} x2={0} y2={6} />
    </>
  ),
  attenuator: ({ comp }) => <CodeBox comp={comp} code="ATT" />,
  isolator: ({ comp }) => {
    const back = String(comp.params?.source ?? '1') === '2'
    return (
      <Box w={24} h={20}>
        <line x1={back ? 12 : -12} y1={0} x2={back ? -12 : 12} y2={0} />
        <polyline points={back ? '-6,-5 -12,0 -6,5' : '6,-5 12,0 6,5'} fill="none" />
      </Box>
    )
  },
  impedance_mismatch: () => (
    <>
      <line x1={-40} y1={0} x2={-14} y2={0} />
      <line x1={14} y1={0} x2={40} y2={0} />
      <rect x={-14} y={-5} width={14} height={10} fill="var(--color-surface)" />
      <rect x={0} y={-10} width={14} height={20} fill="var(--color-surface)" />
    </>
  ),
  lossless_mismatch: ({ comp }) => <CodeBox comp={comp} code="Γ" />,
  tline: () => (
    <Box w={24} h={20}>
      <line x1={-24} y1={0} x2={24} y2={0} />
      <line x1={-24} y1={-6} x2={24} y2={-6} opacity={0.4} />
      <line x1={-24} y1={6} x2={24} y2={6} opacity={0.4} />
    </Box>
  ),
  cpw: () => (
    <Box w={24} h={24}>
      <line x1={-24} y1={-8} x2={24} y2={-8} />
      <line x1={-24} y1={0} x2={24} y2={0} strokeWidth={3} />
      <line x1={-24} y1={8} x2={24} y2={8} />
    </Box>
  ),
  mline: () => (
    <Box w={24} h={20}>
      <line x1={-24} y1={-3} x2={24} y2={-3} strokeWidth={3} />
      <line x1={-24} y1={8} x2={24} y2={8} />
    </Box>
  ),
  coax: () => (
    <Box w={24} h={22}>
      <circle cx={0} cy={0} r={9} />
      <circle cx={0} cy={0} r={2.5} className="sch-fill" />
    </Box>
  ),
  rect_wg: () => (
    <Box w={24} h={22}>
      <rect x={-14} y={-6} width={28} height={12} />
    </Box>
  ),
  circ_wg: () => (
    <Box w={24} h={22}>
      <circle cx={0} cy={0} r={8} />
    </Box>
  ),
  freespace: () => (
    <Box w={24} h={22}>
      <path d="M-16 0 q4 -8 8 0 t8 0 t8 0 t8 0" />
    </Box>
  ),
  distributed: ({ comp }) => <CodeBox comp={comp} code="RLGC" w={24} h={22} />,
  defined_line: ({ comp }) => <CodeBox comp={comp} code="A·ε" w={24} h={22} />,
  port: ({ comp }) => (
    <>
      <line x1={-12} y1={0} x2={0} y2={0} />
      <circle cx={-26} cy={0} r={14} fill="var(--color-surface)" />
      <Upright comp={comp} x={-26} y={0}>
        <text y={4} textAnchor="middle" className="sch-port-num">
          {String(comp.params?.num ?? '').trim() || '#'}
        </text>
      </Upright>
    </>
  ),
  ground: () => (
    <>
      <line x1={0} y1={0} x2={0} y2={8} />
      <line x1={-12} y1={8} x2={12} y2={8} />
      <line x1={-8} y1={13} x2={8} y2={13} />
      <line x1={-4} y1={18} x2={4} y2={18} />
    </>
  ),
  node: () => <circle cx={0} cy={0} r={4} className="sch-fill" />,
  open: () => (
    <>
      <line x1={0} y1={0} x2={12} y2={0} />
      <circle cx={16} cy={0} r={4} fill="var(--color-surface)" />
    </>
  ),
  short: () => (
    <>
      <line x1={0} y1={0} x2={10} y2={0} />
      <Bars x={10} />
    </>
  ),
  match: () => (
    <>
      <polyline points="0,0 8,0 12,-6 18,6 24,-6 30,6 34,0 38,0" fill="none" />
      <Bars x={38} />
    </>
  ),
  load: ({ comp }) => (
    <>
      <line x1={0} y1={0} x2={8} y2={0} />
      <rect x={8} y={-9} width={24} height={18} fill="var(--color-surface)" />
      <Tag comp={comp} x={20}>
        Γ
      </Tag>
      <line x1={32} y1={0} x2={40} y2={0} />
      <Bars x={40} />
    </>
  ),
  delay_open: ({ comp }) => (
    <>
      <DelayLine comp={comp} x1={40} />
      <circle cx={44} cy={0} r={4} fill="var(--color-surface)" />
    </>
  ),
  delay_short: ({ comp }) => (
    <>
      <DelayLine comp={comp} x1={40} />
      <Bars x={40} />
    </>
  ),
  delay_load: ({ comp }) => (
    <>
      <DelayLine comp={comp} x1={40} />
      <rect x={40} y={-9} width={24} height={18} fill="var(--color-surface)" />
      <Tag comp={comp} x={52}>
        Γ
      </Tag>
      <line x1={64} y1={0} x2={72} y2={0} />
      <Bars x={72} />
    </>
  ),
  touchstone: ({ comp }) => <Block comp={comp} label={`S${blockPorts('touchstone', comp.params)}p`} />,
  tee: ({ comp }) => <Block comp={comp} label="Tee" />,
  splitter: ({ comp }) => <Block comp={comp} label="Split" sub={`1:${blockPorts('splitter', comp.params)}`} />,
  mutual: ({ comp }) => (
    <>
      <rect x={-24} y={-14} width={48} height={28} fill="var(--color-surface)" />
      <path d="M-18 -2 a4 5 0 0 1 8 0 a4 5 0 0 1 8 0" fill="none" />
      <path d="M2 -2 a4 5 0 0 1 8 0 a4 5 0 0 1 8 0" fill="none" />
      <Tag comp={comp} y={11}>
        K
      </Tag>
    </>
  ),
}

DRAW.ml = DRAW.mutual
for (const type of Object.keys(BLOCK_ABBR)) DRAW[type] = ({ comp }) => <QubitBlock comp={comp} />

for (const type of Object.keys(COUPLER_LABEL)) {
  DRAW[type] = ({ comp }) => {
    const terms = terminalLayout(type, comp.params)
    return (
      <>
        <PinLeads terms={terms} />
        <rect x={-BOX_HALF_WIDTH} y={-16} width={2 * BOX_HALF_WIDTH} height={32} fill="var(--color-surface)" />
        <PinNumbers comp={comp} terms={terms} />
        <Tag comp={comp} x={0} y={4}>
          {COUPLER_LABEL[type]}
        </Tag>
      </>
    )
  }
}

/**
 * The schematic symbol of one component, in the component's own frame.
 *
 * @param {object} props
 * @param {{type: string, rotation?: number, mirror?: boolean, params?: object}} props.comp the component; its
 *   rotation and mirror only keep the labels upright, since the caller applies the transform itself.
 * @returns {React.ReactNode} the drawing, or null for a type without a symbol.
 */
export default function SchematicSymbol({ comp }) {
  const draw = DRAW[comp.type]
  return draw ? draw({ comp }) : null
}
