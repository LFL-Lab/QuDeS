// Custom icons for the viewer tools. They are drawn on a 24x24 grid with round caps and joins, the same look as the
// lucide icons next to them. They use only currentColor and opacity, so they follow the toolbar button colors in the
// light and dark themes. Every icon carries data-testid="tool-icon-<name>" for the tests.

/** Shared SVG frame of the tool icons. Extra props pass through to the `<svg>`. */
function Svg({ name, size = 24, strokeWidth = 1.75, children, ...rest }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`tool-icon tool-icon-${name}`}
      data-testid={`tool-icon-${name}`}
      {...rest}
    >
      {children}
    </svg>
  )
}

/**
 * Josephson junction: two leads into a box with an X.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function JunctionIcon(props) {
  return (
    <Svg name="junction" {...props}>
      <path d="M2 12h5M17 12h5" />
      <rect x="7" y="7" width="10" height="10" rx="1" />
      <path d="M7 7l10 10M17 7L7 17" />
    </Svg>
  )
}

/**
 * Open end: a trace ending at a gap, with a hatched ground plane beyond it.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function OpenEndIcon(props) {
  return (
    <Svg name="open-end" {...props}>
      <path d="M2 12h8M10 8v8" />
      <path d="M17 4v16" />
      <path d="M17 9l4-4M17 14l4-4M17 19l4-4" opacity="0.7" />
    </Svg>
  )
}

/**
 * Port: a port sheet between a signal bar and a ground bar, with the integration-line arrow.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function PortIcon(props) {
  return (
    <Svg name="port" {...props}>
      <path d="M3 5h18M3 19h18" />
      <path d="M7 5v14M17 5v14" opacity="0.45" />
      <path d="M12 17V8M8.5 11.5L12 8l3.5 3.5" />
    </Svg>
  )
}

/**
 * Lumped port drawn as a line: a dot at the ground end and an arrow to the signal.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function LumpedPortIcon(props) {
  return (
    <Svg name="lumped-port" {...props}>
      <path d="M2 21h8" />
      <circle cx="6" cy="17.5" r="1.5" />
      <path d="M7.1 16.4L19 4.5" />
      <path d="M13.5 4.5H19v5.5" />
      <path d="M14 21h8" opacity="0.45" />
    </Svg>
  )
}

/**
 * Edge port: from the edge of a metal block across to the ground plane.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function EdgePortIcon(props) {
  return (
    <Svg name="edge-port" {...props}>
      <rect x="2" y="7" width="7" height="10" rx="1" fill="currentColor" fillOpacity="0.2" />
      <path d="M9 12h10M15.5 8.5L19 12l-3.5 3.5" />
      <path d="M21 4v16" />
    </Svg>
  )
}

/**
 * Wave port: a port plane over a ground-signal-ground CPW cross-section.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function WavePortIcon(props) {
  return (
    <Svg name="wave-port" {...props}>
      <rect x="3" y="3" width="18" height="11" rx="1.5" opacity="0.6" />
      <path d="M6 8.5c1.5-3.5 3-3.5 4.5 0s3 3.5 4.5 0 2-2 3-1" />
      <path d="M2 19h6M10 19h4M16 19h6" strokeWidth="2.2" />
    </Svg>
  )
}

/**
 * Fine mesh: a coarse grid with a denser patch.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function FineMeshIcon(props) {
  return (
    <Svg name="fine-mesh" {...props}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M12 3v9M3 12h9" opacity="0.5" />
      <path d="M12 12v9M12 12h9" />
      <path d="M16.5 12v9M12 16.5h9" strokeWidth="1.25" />
    </Svg>
  )
}

/**
 * Port object: a port symbol inside selection corners, for Select, then Port.
 *
 * @param {object} props `size` in px, `strokeWidth`, and any other SVG attributes.
 */
export function PortObjectIcon(props) {
  return (
    <Svg name="port-object" {...props}>
      <path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5" opacity="0.7" />
      <path d="M8.5 8h7M8.5 16h7" />
      <path d="M12 14.5v-5M10 11.5l2-2 2 2" />
    </Svg>
  )
}
