// 沿光源到像素的方向反投影到树冠，缝隙越大，雾中散射的光束越亮。
vec4 illuminate(vec2 uv, float t) {
  float aspect = uSize.x / uSize.y;
  float sun = 0.72 + 0.11 * sin(t * 0.15);
  float ray = (uv.x - sun + uv.y * 0.34 / aspect) / (1.0 + uv.y * 0.65);
  vec2 wind = windAt(vec2(sun + ray, 0.40), t);
  float gap = (ray - 0.32 * wind.x) * aspect;
  float leaves = noiseAt(vec2(gap * 4.9, t * 0.17)).r;
  float twigs = noiseAt(vec2(gap * 23.0, t * 0.09)).b;
  float shafts = smoothstep(0.23, 0.90, leaves) * (0.42 + 0.58 * twigs);
  float distanceToSun = uv.y * (1.0 + ray * ray);
  vec2 mist = noiseAt(uv * vec2(aspect, 1.0) * 2.4 - t * vec2(0.16, 0.05) + wind).ga;
  float scatter = shafts * exp2(-1.65 * distanceToSun) * (0.64 + 0.62 * mist.x);
  vec3 shade = uDark ? vec3(0.015, 0.27, 0.21) : vec3(0.03, 0.49, 0.35);
  vec3 sunlit = uDark ? vec3(0.94, 1.0, 0.59) : vec3(1.0, 0.92, 0.52);
  vec4 base = washColor(wind * 2.0);
  base = layer(base, shade, (uDark ? 0.28 : 0.15) * (0.52 + mist.y - shafts * 0.46));
  return layer(base, sunlit, scatter * (uDark ? 0.51 : 0.62));
}
