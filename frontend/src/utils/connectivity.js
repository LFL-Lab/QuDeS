// Input for the Design tab's connectivity check (services/connectivity.py).
//
// The check receives the chip's built design with the design's nets packed into it as `qudes_netlist`: each
// instance's class, its pins as the build placed them, and the document's connections. The check, and a rerun of a
// saved result, then needs nothing else.

/**
 * The design to send to the connectivity check.
 *
 * A chip stack is checked one chip at a time, so only instances on the chip shown are kept, and only connections
 * whose two ends are both kept.
 *
 * @param {object} design The chip shown, as built.
 * @param {object} doc The layout document.
 * @param {object} builtInstances The build's instances by id, each with its `ports`.
 * @param {function(string): boolean} [onChip] Whether an instance is on the chip shown.
 * @returns {object} `design` plus { qudes_netlist: { instances: { id: { component, ports } }, connections } }.
 */
export function withNetlist(design, doc, builtInstances, onChip = () => true) {
  const instances = {}
  for (const instance of doc?.instances ?? []) {
    if (!onChip(instance.id)) continue
    instances[instance.id] = { component: instance.component, ports: builtInstances?.[instance.id]?.ports ?? [] }
  }
  const connections = (doc?.connections ?? [])
    .filter((c) => instances[c.a?.instance] && instances[c.b?.instance])
    .map((c) => ({ id: c.id, kind: c.kind, a: c.a, b: c.b }))
  return { ...design, qudes_netlist: { instances, connections } }
}
