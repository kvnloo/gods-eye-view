// Used by the diorama's scene composite, before the DOM HUD is drawn.
export const CITY_SCENE_GRADE_GLSL = /* glsl */ `
vec3 gradeCityScene(vec3 rgb) {
  float peak = max(rgb.r, max(rgb.g, rgb.b));
  float floorChannel = min(rgb.r, min(rgb.g, rgb.b));
  float saturation = (peak - floorChannel) / max(peak, 0.0001);
  float rolloff = 0.45 * smoothstep(0.18, 0.60, saturation);
  float luminance = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  return mix(rgb, vec3(luminance), rolloff);
}
`;
