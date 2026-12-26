// 交叉波的高度梯度给出水面法线。折射后的光线同时驱动深处的底色位移与焦散。
vec4 illuminate(vec2 uv, float t) {
  vec2 p = uv * vec2(uSize.x / uSize.y, 1.0);
  vec2 current = noiseAt(p * vec2(1.6, 3.0) + vec2(0.08, -0.12) * t).rg - 0.5;
  vec2 q = p + 0.09 * current;
  vec3 waves = cos(vec3(dot(q, vec2(5.4, 9.0)), dot(q, vec2(-7.8, 12.3)), dot(q, vec2(12.1, 4.9)))
                   + t * vec3(0.74, -0.56, 0.41));
  vec2 slope = vec2(dot(waves, vec3(0.24, -0.34, 0.17)), dot(waves, vec3(0.39, 0.54, 0.07)));
  vec3 normal = normalize(vec3(slope, 1.0));
  vec3 ray = refract(vec3(0.0, 0.0, -1.0), normal, 1.0 / 1.333);
  vec2 bend = ray.xy / -ray.z * (0.4 + 0.85 * uv.y);
  vec4 base = washColor(bend);
  vec2 bed = (p + bend) * vec2(1.25, 3.6) + vec2(0.18, -0.07) * t;
  vec2 ripple = noiseAt(bed + current * 0.5).rg - 0.5;
  float filaments = min(abs(ripple.x + 0.13 * ripple.y), abs(ripple.y - 0.21 * ripple.x));
  float caustic = (0.78 * bell(filaments * 17.0) + 0.55 * bell(filaments * 7.5)) * (0.65 + 0.7 * current.y);
  float shaft = noiseAt(vec2(p.x * 4.0 + uv.y * 1.26 + bend.x, t * 0.15)).b;
  vec3 ocean = uDark ? vec3(0.01, 0.20, 0.41) : vec3(0.11, 0.51, 0.83);
  vec3 foam = uDark ? vec3(0.17, 0.88, 1.0) : vec3(0.00, 0.65, 0.84);
  base = layer(base, ocean, (uDark ? 0.38 : 0.12) * (0.4 + 0.6 * uv.y));
  return layer(base, foam, (uDark ? 0.18 : 0.13) * (caustic * (1.05 - uv.y * 0.65) + shaft * shaft * (1.0 - uv.y)));
}
