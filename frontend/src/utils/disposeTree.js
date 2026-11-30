/**
 * Frees the geometries and materials of everything under a three.js object.
 *
 * Used by the 3D views (SimModel3D, StackScene, MeshScene) when they unmount or rebuild their scene.
 *
 * @param {object} object The three.js root object to walk.
 */
export function disposeTree(object) {
  object.traverse((o) => {
    o.geometry?.dispose()
    o.material?.dispose()
  })
}
