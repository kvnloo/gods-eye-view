// Paint broken foam crests over the water-side OSM distance contours.
export function paintShoreFoam(context, field, left, top, pixelsPerMeter) {
  const { n, cell, ids, dist } = field;
  const samplesPerCell = 3;
  const size = n * samplesPerCell;
  const foam = new OffscreenCanvas(size, size);
  const paint = foam.getContext('2d');
  const image = paint.createImageData(size, size);
  const distanceAt = (column, row) => dist[Math.min(n - 1, Math.max(0, row)) * n + Math.min(n - 1, Math.max(0, column))];
  for (let row = 0; row < size; row++) {
    const y = (row + 0.5) / samplesPerCell;
    const j = Math.floor(y - 0.5);
    const fy = y - 0.5 - j;
    for (let column = 0; column < size; column++) {
      const x = (column + 0.5) / samplesPerCell;
      const index = Math.floor(y) * n + Math.floor(x);
      if (!ids[index] || dist[index] * cell > 116) continue;
      const i = Math.floor(x - 0.5);
      const fx = x - 0.5 - i;
      const upper = distanceAt(i, j) * (1 - fx) + distanceAt(i + 1, j) * fx;
      const lower = distanceAt(i, j + 1) * (1 - fx) + distanceAt(i + 1, j + 1) * fx;
      const depth = ((upper * (1 - fy) + lower * fy) - 0.5) * cell;
      const east = x * cell;
      const south = y * cell;
      const phase = depth * 0.72 + 1.35 * Math.sin(east * 0.12 + south * 0.17);
      const crest = Math.pow(Math.max(0, Math.cos(phase)), 4);
      const breakup = 0.28 + 0.72 * Math.pow(Math.sin(east * 0.22 - south * 0.15), 2);
      const fade = Math.max(0, 1 - depth / 108) ** 2;
      const opacity = crest * breakup * fade * 0.57;
      const offset = (row * size + column) * 4;
      image.data[offset] = 232;
      image.data[offset + 1] = 241;
      image.data[offset + 2] = 220;
      image.data[offset + 3] = Math.round(255 * opacity);
    }
  }
  paint.putImageData(image, 0, 0);
  const width = n * cell * pixelsPerMeter;
  context.drawImage(foam, left, top, width, width);
}
