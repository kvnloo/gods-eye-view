// Apply the display-space roll-off to the lit diorama surfaces.
export const CITY_SCENE_GRADE_GLSL = /* glsl */ `
vec3 gradeCitySurface(vec3 linearRgb) {
  vec3 rgb = czm_linearToSrgb(linearRgb);
  float peak = max(rgb.r, max(rgb.g, rgb.b));
  float floorChannel = min(rgb.r, min(rgb.g, rgb.b));
  float saturation = (peak - floorChannel) / max(peak, 0.0001);
  float rolloff = 0.45 * smoothstep(0.18, 0.60, saturation);
  float luminance = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  return czm_srgbToLinear(mix(rgb, vec3(luminance), rolloff));
}
`;
