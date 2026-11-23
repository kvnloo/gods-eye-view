// Bake the lighting response of curved wavelets into the ground base color.
export function paintWaterMaterial(mask, scale) {
  const { width, height } = mask;
  const context = mask.getContext('2d');
  const raster = context.getImageData(0, 0, width, height);
  const pixels = raster.data;

  for (let row = 0; row < height; row++) {
    const y = row / scale;
    const bend = 1.4 * Math.sin(y * 0.13);
    for (let col = 0; col < width; col++) {
      const i = 4 * (row * width + col);
      if (!pixels[i + 3]) continue;
      const x = col / scale;
      const swell = Math.sin(x * 0.085 - y * 0.11);
      const phase = x * 0.42 + y * 1.6 + bend + 2 * swell;
      const crossWave = Math.sin(x * 0.83 - y * 0.67 + bend);
      const slope = Math.cos(phase + 0.65 * crossWave);
      const crest = Math.max(0, slope);
      const light = 14 * slope + 24 * crest ** 4 + 7 * crossWave + 9 * swell;
      pixels[i] = 98 + light;
      pixels[i + 1] = 158 + light;
      pixels[i + 2] = 164 + light;
    }
  }

  context.putImageData(raster, 0, 0);
  return mask;
}
