// A flip chip loaded on the Simulate page as one design (backend stack_sim.merge, trimmed): Level 1 face up, Level 2
// face down 10 um above it, each chip's layer 1 on GDS layers 1 and 1001.
export const STACK_DESIGN = {
  units: 'mm',
  chips: [
    { name: 'chip1', bounds: [-1, -1, 1, 1] },
    { name: 'chip2', bounds: [-0.6, -0.8, 1, 0.8] },
  ],
  layers: [1, 1001],
  components: [],
  shapes: [],
  stack: {
    whole: true,
    layer_base: 1000,
    chips: [
      { id: 'chip1', label: 'Level 1', index: 0, thickness: 0.5, material: 'silicon', flipped: false, z_face: 0, layers: { 1: 1 } },
      { id: 'chip2', label: 'Level 2 · readout', index: 1, thickness: 0.5, material: 'sapphire', flipped: true, z_face: 0.01, layers: { 1: 1001 } },
    ],
    fixtures: [],
  },
}
