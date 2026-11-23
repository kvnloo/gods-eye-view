// The water field measures distance on the wet side. Use its first wet row
// of cells to measure the land-side setback to the raster's actual cell edges.
function shoreDistance(water, x, y) {
  const { n, half, cell, dist } = water;
  const col = Math.floor((x + half) / cell);
  const row = Math.floor((half - y) / cell);
  const reach = Math.ceil(8 / cell);
  let distance = Infinity;
  for (let j = Math.max(0, row - reach); j <= Math.min(n - 1, row + reach); j++) {
    for (let i = Math.max(0, col - reach); i <= Math.min(n - 1, col + reach); i++) {
      if (dist[j * n + i] !== 1) continue;
      const dx = Math.max(0, Math.abs(x - (-half + (i + 0.5) * cell)) - cell / 2);
      const dy = Math.max(0, Math.abs(y - (half - (j + 0.5) * cell)) - cell / 2);
      distance = Math.min(distance, Math.hypot(dx, dy));
    }
  }
  return distance;
}

function boulder(soup, random, color) {
  const sides = 6;
  const rings = [-0.22, 0.26, 0.88].map((height, ring) =>
    Array.from({ length: sides }, (_, i) => {
      const angle = (i + ring * 0.13) * Math.PI * 2 / sides;
      const radius = (ring === 0 ? 0.72 : ring === 1 ? 0.96 : 0.57) * (0.8 + random() * 0.2);
      return [Math.cos(angle) * radius, Math.sin(angle) * radius * 0.76, height + random() * 0.16];
    }),
  );
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    soup.quad(rings[0][i], rings[0][j], rings[1][j], rings[1][i], color);
    soup.quad(rings[1][i], rings[1][j], rings[2][j], rings[2][i], color);
  }
  for (let i = 1; i < sides - 1; i++) soup.tri(rings[2][0], rings[2][i], rings[2][i + 1], color);
  return { soup, instances: [] };
}

export function addShoreRocks({ water, radius, heightAt, free, random, makeSoup, color, protos }) {
  if (!water) return;
  const shapes = Array.from({ length: 3 }, () => boulder(makeSoup(), random, color));
  const place = (x, y, scale) => {
    if (water.at(x, y) || !free(x, y, scale)) return false;
    const distance = shoreDistance(water, x, y);
    if (distance < Math.max(2, scale) || distance > 8) return false;
    const shape = shapes[Math.floor(random() * shapes.length)];
    shape.instances.push([x, y, heightAt(x, y), scale, random() * Math.PI * 2]);
    return true;
  };

  const { half, cell, n, ids } = water;
  const seeds = [];
  const limit = Math.min(half, radius);
  for (let y = -limit; y < limit; y += 4) {
    for (let x = -limit; x < limit; x += 4) {
      const px = x + random() * 4;
      const py = y + random() * 4;
      const col = Math.floor((px + half) / cell);
      const row = Math.floor((half - py) / cell);
      if (col < 1 || col >= n - 1 || row < 1 || row >= n - 1 || ids[row * n + col]) continue;
      const distance = shoreDistance(water, px, py);
      if (distance >= 2 && distance <= 8) seeds.push([px, py]);
    }
  }
  // Shuffle across the shore before imposing the cap so no raster quadrant wins by scan order.
  let clusters = 0;
  for (let i = seeds.length - 1; i >= 0 && clusters < 220; i--) {
    const pick = Math.floor(random() * (i + 1));
    [seeds[i], seeds[pick]] = [seeds[pick], seeds[i]];
    const [x, y] = seeds[i];
    const size = 1.05 + random() * 1.1;
    if (!place(x, y, size)) continue;
    clusters++;
    for (let j = 0; j < 2; j++) {
      const angle = random() * Math.PI * 2;
      const offset = size + 0.35 + random() * 0.85;
      place(x + Math.cos(angle) * offset, y + Math.sin(angle) * offset, 0.38 + random() * 0.55);
    }
  }
  shapes.forEach((shape, i) => {
    if (shape.instances.length) protos.set(`shore-rock:${i}`, shape);
  });
}
