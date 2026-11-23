// An overhead approximation of sky occlusion from nearby roofs and crowns.
// Raster rows run south to north to match the shader's model-space UVs.
export function dioramaOcclusion({ houses, trees }, radius) {
  const size = 512;
  const scale = size / (2 * radius);
  const pixel = (metres) => (metres + radius) * scale;
  const mask = new OffscreenCanvas(size, size);
  const ctx = mask.getContext('2d');
  ctx.fillStyle = '#fff';
  for (const { corners } of houses) {
    ctx.beginPath();
    for (const [x, y] of corners) ctx.lineTo(pixel(x), pixel(y));
    ctx.closePath();
    ctx.fill();
  }
  ctx.globalAlpha = 0.55;
  for (const { x, y, r } of trees) {
    ctx.beginPath();
    ctx.arc(pixel(x), pixel(y), r * scale, 0, Math.PI * 2);
    ctx.fill();
  }

  const blurred = new OffscreenCanvas(size, size).getContext('2d');
  blurred.fillStyle = '#000';
  blurred.fillRect(0, 0, size, size);
  blurred.filter = `blur(${4 * scale}px)`;
  blurred.drawImage(mask, 0, 0);
  return {
    typedArray: new Uint8Array(blurred.getImageData(0, 0, size, size).data),
    width: size,
    height: size,
    repeat: false,
  };
}

export const DIORAMA_FILL_GLSL = /* glsl */ `
vec3 dioramaFill(vec2 xy, float hemi, bool isGround) {
  vec2 uv = xy * u_occlusionScale + 0.5;
  float covered = texture(u_occlusion, uv).r;
  // Elevated facets retain more sky exposure than surfaces at ground level.
  float visibility = 1.0 - covered * (isGround ? 0.82 : 0.47);
  // A broad sky lobe varies the fill even across surfaces with constant normals.
  float skyLobe = smoothstep(-70.0, 70.0, dot(xy, vec2(0.6, -0.8)));
  return mix(u_groundAmb, u_skyAmb, hemi) * u_ambient
       * visibility * mix(0.77, 1.23, skyLobe);
}
`;
