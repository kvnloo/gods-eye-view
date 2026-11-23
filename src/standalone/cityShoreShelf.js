// Project a submerged shelf from the shoreline distance field into the ground
// texture. The cross-section starts shallow, drops through the slope, and
// joins the basin with zero slope. Distances are in fixture metres.
export function paintShoreShelf(context, field, x, y, scale) {
  const shelfWidth = 180;
  const { n, half, cell, ids, dist } = field;
  const size = cell * scale;
  const shelf = new OffscreenCanvas(context.canvas.width, context.canvas.height);
  const band = shelf.getContext('2d');
  band.fillStyle = '#2f9fb0';
  for (let row = 0; row < n; row++) {
    const top = y(half - row * cell);
    let start = 0;
    let previous = 0;
    for (let col = 0; col <= n; col++) {
      const index = row * n + col;
      const t = col < n && ids[index] ? Math.min(1, (dist[index] - 0.5) * cell / shelfWidth) : 0;
      const opacity = Math.round(140 * t * t * (3 - 2 * t));
      if (opacity === previous) continue;
      if (previous > 0) {
        band.globalAlpha = previous / 255;
        band.fillRect(x(-half + start * cell), top, (col - start) * size, size);
      }
      start = col;
      previous = opacity;
    }
  }
  context.save();
  context.filter = `blur(${(5 * scale).toFixed(1)}px)`;
  context.drawImage(shelf, 0, 0);
  context.restore();
}
