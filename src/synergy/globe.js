// Own only the deck's entities. The app keeps control of rendering and input.
export function reliefGlobe({ viewer, requestRender }, C) {
  const owned = [];
  const camera = viewer.camera;
  function clear() {
    for (const entity of owned.splice(0)) viewer.entities.remove(entity);
    requestRender();
  }
  const point = (lon, lat, alt = 1000) =>
    C.Cartesian3.fromDegrees(lon, lat, alt);
  function draw(dossiers, layers) {
    clear();
    for (const { start, end, path } of dossiers) {
      if (layers.includes('corridors')) {
        const material = C.Color.fromCssColorString('#54edc9');
        owned.push(
          viewer.entities.add({
            polyline: {
              positions: path.map(([lon, lat]) => point(lon, lat)),
              width: 4,
              material,
              depthFailMaterial: material,
            },
          }),
        );
      }
      if (layers.includes('sites'))
        for (const site of [start, end]) {
          owned.push(
            viewer.entities.add({
              name: site.name,
              position: point(site.lon, site.lat),
              point: {
                pixelSize: 13,
                color: site === start ? C.Color.WHITE : C.Color.ORANGE,
                outlineColor: C.Color.BLACK,
                outlineWidth: 2,
                disableDepthTestDistance: Number.POSITIVE_INFINITY,
              },
            }),
          );
        }
    }
    requestRender();
  }
  function go({ x, y, zoom }) {
    camera.cancelFlight();
    camera.setView({
      destination: point(x, y, zoom),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    requestRender();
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
