// 不同尺度的尘埃随大尺度气流卷曲。星云和渐变光带共用一条弧线。
vec4 illuminate(vec2 uv, float t) {
  vec2 p = vec2(uv.x * uSize.x / uSize.y, uv.y);
  vec2 drift = t * vec2(0.055, -0.027);
  vec2 flow = noiseAt(p * 1.5 - drift).rg - 0.5;
  vec2 q = p * 2.5 + flow * 1.12 - drift;
  vec2 nebula = noiseAt(q).ba * 0.52 + noiseAt(q * 2.17 + drift).gr * 0.27
              + noiseAt(q * 4.31).rg * 0.14 + noiseAt(p * 31.0 + flow).ab * 0.07;
  float phase = uv.x * 6.5 - 0.32 * t;
  float h = uv.y - 0.60 - 0.16 * sin(phase) - 0.055 * cos(phase * 2.0 + 0.36 * t);
  float dust = bell((h - flow.x * 0.24) * 3.7) * smoothstep(0.25, 0.76, nebula.x);
  float plume = sin(uv.x * 8.2 - 0.52 * t + nebula.y * 2.0) * 0.5 + 0.5;
  vec3 indigo = uDark ? vec3(0.25, 0.37, 0.96) : vec3(0.29, 0.36, 0.91);
  vec3 orchid = uDark ? vec3(0.92, 0.33, 0.80) : vec3(0.79, 0.36, 0.82);
  vec3 tint = mix(indigo, orchid, smoothstep(0.06, 0.95, plume));
  vec4 base = washColor(flow * 0.34);
  base = layer(base, tint, dust * (uDark ? 0.59 : 0.35));

  float arc = h + 0.032 * sin(phase * 3.0 + 0.47 * t) + 0.11 * flow.y;
  float sweep = bell(arc * 14.0) * 0.29 + bell(arc * 53.0) * 0.24;
  float pulse = 0.47 + 0.38 * cos(phase * 2.0 - 0.59 * t) + 0.35 * nebula.y;
  vec3 core = uDark ? mix(tint, vec3(0.93, 0.87, 1.0), 0.54) : tint;
  return layer(base, core, sweep * pulse * (uDark ? 0.78 : 0.57));
}
