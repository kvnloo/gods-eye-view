// Paint smooth patches into the grass albedo in terrain space, then reuse the
// texture for park polygons so the same colour variation crosses their edges.
export function grassMaterial(context, size, pixelsPerMetre, random) {
  const canvas = new OffscreenCanvas(size, size);
  const paint = canvas.getContext('2d');
  paint.fillStyle = '#839d60';
  paint.fillRect(0, 0, size, size);

  const colours = ['#a8b784', '#708653', '#a7a97a', '#657d52'];
  for (let i = 0; i < 1050; i++) {
    const x = random() * size;
    const y = random() * size;
    const radius = (6 + 26 * random()) * pixelsPerMetre;
    const gradient = paint.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, colours[i % colours.length]);
    gradient.addColorStop(1, colours[i % colours.length] + '00');
    paint.fillStyle = gradient;
    paint.fillRect(x - radius, y - radius, 2 * radius, 2 * radius);
  }
  return context.createPattern(canvas, 'no-repeat');
}
