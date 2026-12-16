/** Draw the verified, immutable scenarios without an Entity visualizer. */
export function reliefGlobe({ viewer, dataManager, requestRender }, C) {
  const { camera, scene } = viewer;
  const sites = scene.primitives.add(new C.PointPrimitiveCollection());
  const routes = scene.primitives.add(new C.PolylineCollection());
  const point = (lon, lat, alt = 1000) =>
    C.Cartesian3.fromDegrees(lon, lat, alt);
  // Route review needs precise stops. Long coasts also keep the app's
  // camera hold active until Cesium emits moveEnd after its quiet period.
  const controls = scene.screenSpaceCameraController;
  const { inertiaZoom, inertiaSpin } = controls;
  controls.inertiaZoom = 0;
  controls.inertiaSpin = 0;
  let previous = '';
  let disposed = false;
  // Keep live data out of this simulation unless the reviewer chooses it.
  // Existing layers, explicit controls and saved preferences stay intact.
  const release = dataManager.addVisibilityGuard(({ origin, enabled }) =>
    origin === 'smart' && enabled ? 'synergy-simulation' : null,
  );

  function clear() {
    if (disposed) return;
    disposed = true;
    release();
    if (viewer.isDestroyed()) return;
    // Preserve edits made in Display while reviewing.
    if (controls.inertiaZoom === 0) controls.inertiaZoom = inertiaZoom;
    if (controls.inertiaSpin === 0) controls.inertiaSpin = inertiaSpin;
    scene.primitives.remove(sites);
    scene.primitives.remove(routes);
    requestRender('synergy-clear');
  }

  function draw(dossiers, layers) {
    const showRoutes = layers.includes('corridors');
    const showSites = layers.includes('sites');
    const key = JSON.stringify([
      showRoutes,
      showSites,
      dossiers.map((d) => d.id),
    ]);
    if (disposed || key === previous) return;
    previous = key;
    routes.removeAll();
    sites.removeAll();
    for (const { id, start, end, path } of dossiers) {
      if (showRoutes) {
        routes.add({
          id: 'synergy/route/' + id,
          positions: path.map(([lon, lat]) => point(lon, lat)),
          width: 4,
          material: C.Material.fromType('Color', {
            color: C.Color.fromCssColorString('#54edc9'),
          }),
        });
      }
      if (showSites) {
        for (const site of [start, end]) {
          sites.add({
            id: 'synergy/site/' + id + '/' + site.name,
            position: point(site.lon, site.lat),
            pixelSize: 13,
            color: site === start ? C.Color.WHITE : C.Color.ORANGE,
            outlineColor: C.Color.BLACK,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          });
        }
      }
    }
    requestRender('synergy-geometry');
  }

  function go({ x, y, zoom }) {
    camera.cancelFlight();
    camera.setView({
      destination: point(x, y, zoom),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    requestRender('synergy-camera');
  }
  return {
    draw,
    clear,
    go,
    focus({ start, end, km }) {
      go({
        x: (start.lon + end.lon) / 2,
        y: (start.lat + end.lat) / 2,
        zoom: Math.max(85000, km * 1900),
      });
    },
    read() {
      const p = camera.positionCartographic;
      return {
        x: C.Math.toDegrees(p.longitude),
        y: C.Math.toDegrees(p.latitude),
        zoom: p.height,
      };
    },
  };
}
