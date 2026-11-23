// Paint broken wave crests over the water layer using the OSM raster's
// distance to land. All lengths are in metres so the bands survive changes
// in fixture and texture resolution.
export function paintShoreFoam(context, field, radius) {
  const size = context.canvas.width / 2;
  const overlay = new OffscreenCanvas(size, size);
  const paint = overlay.getContext('2d');
  const foam = paint.createImageData(size, size);
  const { cell, half, n, ids, dist } = field;
  const spacing = (2 * radius) / size;
  const clampCell = (index) => Math.min(n - 1, Math.max(0, index));

  for (let row = 0; row < size; row++) {
    const y = (row + 0.5) * spacing + half - radius;
    if (y < 0 || y >= n * cell) continue;
    const gridY = y / cell - 0.5;
    const top = Math.floor(gridY);
    const row0 = clampCell(top) * n;
    const row1 = clampCell(top + 1) * n;
    const fy = gridY - top;
    const waterRow = Math.floor(y / cell) * n;
    for (let col = 0; col < size; col++) {
      const x = (col + 0.5) * spacing + half - radius;
      const waterCol = Math.floor(x / cell);
      if (waterCol < 0 || waterCol >= n || !ids[waterRow + waterCol]) continue;
      if (dist[waterRow + waterCol] * cell > 72 + cell) continue;

      const gridX = x / cell - 0.5;
      const left = Math.floor(gridX);
      const col0 = clampCell(left);
      const col1 = clampCell(left + 1);
      const fx = gridX - left;
      const d0 = dist[row0 + col0] * (1 - fx) + dist[row0 + col1] * fx;
      const d1 = dist[row1 + col0] * (1 - fx) + dist[row1 + col1] * fx;
      const depth = ((1 - fy) * d0 + fy * d1 - 0.5) * cell;
      const fade = Math.min(1, Math.max(0, depth / 3), Math.max(0, 1 - depth / 72));
      const phase = depth * 0.83 + 0.7 * Math.sin(x * 0.16 + y * 0.11);
      const crest = Math.max(0, Math.cos(phase)) ** 4;
      const breakup = 0.25 + 0.75 * Math.max(0, Math.sin(x * 0.31 - y * 0.24 + Math.sin(y * 0.13)));
      const pixel = 4 * (row * size + col);
      foam.data[pixel] = 225;
      foam.data[pixel + 1] = 237;
      foam.data[pixel + 2] = 217;
      foam.data[pixel + 3] = Math.round(170 * fade * crest * breakup);
    }
  }

  paint.putImageData(foam, 0, 0);
  context.drawImage(overlay, 0, 0, context.canvas.width, context.canvas.height);
}
