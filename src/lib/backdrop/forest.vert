void background(float t) {
  vec3 x = vec3(0.16 + sin(t * 0.19) * 0.12, 0.50 + cos(t * 0.16) * 0.14, 0.84 + sin(t * 0.17 + 1.2) * 0.12);
  vec3 y = vec3(0.76 + cos(t * 0.16) * 0.08, 0.86 + sin(t * 0.18) * 0.07, 0.74 + cos(t * 0.20 + 0.5) * 0.09);
  wash(x, y, vec3(0.36, 0.40, 0.34), vec3(0.02, 0.36, 0.68), uDark ? 0.26 : 0.20);
}

vec2 canopy(float u, float layer, float d, float t) {
  float sway = sin(u * PI * 1.8 + t * (0.28 + layer * 0.06) + layer * 1.9) * 0.62
             + cos(u * PI * 3.1 - t * 0.2 + layer * 1.1) * 0.38;
  vec2 uv = vec2(u, 0.44 + d * 0.28 - sway * (0.10 + d * 0.04));
  vec2 wind = windAt(uv, t);
  uv.y += vReveal * (wind.y + 0.45 * wind.x) * (0.58 + d * 0.44);
  return uSize * uv;
}

void foreground(int id, float t) {
  int steps = uGrid.x;
  int veils = 2 * steps * uGrid.y;
  if (id < veils) {
    float layer = float(id / (2 * steps));
    float d = layer / float(uGrid.y - 1);
    float s = float(id % steps);
    vec3 tint = palette(d * 0.55 + t * 0.04);
    if ((id / steps) % 2 == 0) {
      float u = (s + float(gl_VertexID & 1)) / float(steps);
      vec2 top = canopy(u, layer, d, t);
      float alpha = uDark ? 0.11 + d * 0.05 : 0.08 + d * 0.045;
      vec2 pixel = band(top, uSize.y, vec4(tint, alpha), 0.0);
      float start = uSize.y * (0.30 + d * 0.28);
      vGradient = vec2((pixel.y - start) / (uSize.y - start), 0.0);
    } else {
      curve(canopy(s / float(steps), layer, d, t), canopy((s + 1.0) / float(steps), layer, d, t),
              0.90, vec4(tint, uDark ? 0.26 : 0.20));
    }
    return;
  }

  int i = (id - veils) / 2;
  vec4 seed = uSeeds[i];
  float progress = fract(seed.y + t * (0.028 + seed.z * 0.026));
  float x = seed.x + sin(t * (0.55 + seed.z * 0.5) + float(i) * 1.7) * 0.032;
  vec2 uv = vec2(x, 0.98 - progress * 0.82);
  vec2 wind = windAt(uv, t);
  vec2 p = uSize * (uv + vReveal * wind * vec2(0.86, 0.65));
  float breath = 0.35 + 0.65 * (0.5 + 0.5 * sin(t * (1.2 + seed.z * 1.6) + float(i) * 2.4));
  float alpha = breath * sin(progress * PI) * (uDark ? 0.86 : 0.66);
  if (alpha < 0.05) alpha = 0.0;
  float sun = vReveal * smoothstep(-0.025, 0.065, wind.x) * seed.w;
  vec3 tint = mix(palette(seed.z * 0.7 + 0.25), vec3(0.98, 0.93, 0.36), sun);
  if (id % 2 == 0) {
    halo(p, 4.5 + seed.w * 6.5 + 4.5 * sun, vec4(tint, alpha * 0.75), vec2(0.42, alpha * 0.22));
  } else {
    circle(p, 1.0 + seed.w * 0.9, vec4(uDark ? vec3(220, 252, 231) / 255.0 : tint, alpha));
  }
}
