import { prng } from '../data/cityDioramaMesh.js';

// Scatter windrows of individual foam flecks. The coastline controls their
// density and the water mask clips them at headlands and small islands.
export function paintWaterFoam(context, field, projectX, projectY, scale, waterMask) {
  const { n, cell, half, ids, dist } = field;
  const foam = new OffscreenCanvas(waterMask.width, waterMask.height);
  const brush = foam.getContext('2d');
  const random = prng(613);
  brush.fillStyle = '#e1edda';

  for (let row = 0; row < n; row++) {
    for (let column = 0; column < n; column++) {
      const index = row * n + column;
      if (!ids[index]) continue;
      const depth = (dist[index] - 0.5) * cell;
      const influence = Math.exp(-depth / 190);
      const x = (column + random()) * cell - half;
      const y = half - (row + random()) * cell;
      const px = projectX(x);
      const py = projectY(y);
      if (px < -20 || py < -20 || px > foam.width + 20 || py > foam.height + 20) continue;

      // Loose clusters follow the wind across the bay, with gaps between rafts.
      const windrow = 0.5 + 0.5 * Math.cos((y - 0.32 * x) / 10 + Math.sin(x / 36));
      if (random() > influence * (0.12 + 0.75 * windrow ** 3)) continue;
      const length = (2 + random() * 6) * scale;
      const width = (0.4 + random() * 1.2) * scale;
      brush.globalAlpha = (0.22 + 0.38 * random()) * Math.sqrt(influence);
      brush.beginPath();
      brush.ellipse(px, py, length, width, -0.31 + (random() - 0.5) * 0.3, 0, Math.PI * 2);
      brush.fill();
    }
  }

  brush.globalAlpha = 1;
  brush.globalCompositeOperation = 'destination-in';
  brush.drawImage(waterMask, 0, 0);
  context.drawImage(foam, 0, 0);
}
