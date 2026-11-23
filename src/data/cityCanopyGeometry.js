// One crown prototype is shared by every instance of a broadleaf variant.
export function appendClusteredCanopy(soup, ico, x, y, z, radius, color, random, lowDetail) {
  const turn = Math.PI * 2;
  const rotation = random() * turn;
  const branches = lowDetail ? 3 : 4;

  appendLobe(soup, ico, x, y, z + radius * 0.66, radius * 0.75, radius * 0.78, color);
  for (let i = 0; i < branches; i++) {
    const angle = rotation + (i * turn) / branches + (random() - 0.5) * 0.35;
    const offset = radius * (0.57 + random() * 0.12);
    const width = radius * (0.44 + random() * 0.1);
    const height = radius * (0.28 + random() * 0.25);
    appendLobe(soup, ico, x + Math.cos(angle) * offset, y + Math.sin(angle) * offset,
      z + height, width, width * 1.15, color);
  }
}

function appendLobe(soup, { v, f }, x, y, z, width, height, color) {
  const positions = v.map(([a, b, c]) => [x + a * width, y + b * width, z + c * height]);
  // The ellipsoid normal follows the inverse scale of the unit sphere normal.
  const normals = v.map(([a, b, c]) => {
    const vertical = c * width / height;
    const length = Math.hypot(a, b, vertical);
    return [a / length, b / length, vertical / length];
  });
  for (const face of f) {
    for (const index of face) {
      soup.p.push(...positions[index]);
      soup.n.push(...normals[index]);
      soup.c.push(...color, 1);
    }
  }
}
