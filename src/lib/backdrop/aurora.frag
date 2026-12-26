// 两级流动的坐标场同时扭曲底色和极光帘，细褶沿光帘的切向移动。
vec4 illuminate(vec2 uv, float t) {
  vec2 p = vec2(uv.x * uSize.x / uSize.y, uv.y);
  vec2 drift = vec2(-0.15, 0.08) * t;
  vec2 current = noiseAt(p * 1.12 + drift).rg - 0.5;
  vec2 eddy = noiseAt(p * 2.1 + 0.85 * current - drift.yx).ba - 0.5;
  vec2 flow = current * 0.25 + eddy * 0.10;
  vec4 base = washColor(flow);

  float x = uv.x + 0.024 * flow.x + 0.018 * sin(uv.y * 4.0 + t * 0.3);
  float roll = sin(x * 8.2 - t * 0.38);
  float fold = sin(x * 15.0 + t * 0.46 + roll * 1.45);
  float ridge = 0.56 + 0.135 * roll + 0.065 * fold + flow.y * 0.62;
  float h = ridge - uv.y;
  float sweep = 0.5 + 0.5 * sin(x * 8.0 + t * 0.55 + fold);
  float strand = noiseAt(vec2((p.x + flow.x * 0.22 + 0.16 * h) * 32.0, 0.22 * t + h)).r;
  float curtain = exp2(-abs(h) * (h > 0.0 ? 5.5 : 25.0)) * (0.50 + 0.5 * strand);
  float second = h + 0.11 + 0.16 * sin(6.2 * x + t * 0.29) - 0.08 * fold;
  vec3 cyan = uDark ? vec3(0.14, 0.88, 0.83) : vec3(0.02, 0.72, 0.82);
  vec3 violet = uDark ? vec3(0.52, 0.43, 1.0) : vec3(0.43, 0.34, 0.96);
  vec3 pink = vec3(1.0, 0.40, 0.67);
  vec3 tint = mix(cyan, violet, smoothstep(0.12, 0.63, x + flow.x));
  tint = mix(tint, pink, smoothstep(0.57, 0.93, x - 0.08 * roll));
  float light = curtain * (0.25 + 0.16 * sweep) + 0.13 * bell(h * 42.0);
  base = layer(base, mix(violet, cyan, sweep), (0.17 * bell(second * 13.0) + 0.13 * bell(second * 49.0)) * (uDark ? 1.0 : 0.67));
  return layer(base, tint, light * (uDark ? 1.0 : 0.66));
}
