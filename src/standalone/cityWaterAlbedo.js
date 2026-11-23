// East/north ground texture scale in pixels per metre. The periodic phases
// keep the painted ripple crests continuous across tile boundaries.
export function cityWaterAlbedo(context, pixelsPerMetre) {
  const size = 128;
  const tile = new OffscreenCanvas(size, size);
  const paint = tile.getContext('2d');
  const image = paint.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    const v = (y / size) * 2 * Math.PI;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 2 * Math.PI;
      const swell = Math.sin(u - 2 * v);
      const ripple = Math.sin(2 * u + 9 * v + 1.4 * Math.sin(2 * u - v));
      const crossing = Math.sin(4 * u + 15 * v + Math.cos(u + 2 * v));
      const light = 8 * swell + 12 * ripple + 5 * crossing + 12 * Math.max(0, ripple) ** 4;
      const offset = (y * size + x) * 4;
      image.data[offset] = 99 + light;
      image.data[offset + 1] = 154 + light;
      image.data[offset + 2] = 165 + light;
      image.data[offset + 3] = 255;
    }
  }
  paint.putImageData(image, 0, 0);
  const pattern = context.createPattern(tile, 'repeat');
  const scale = (96 * pixelsPerMetre) / size;
  pattern.setTransform(new DOMMatrix([scale, 0, 0, scale, 0, 0]));
  return pattern;
}
