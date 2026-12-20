void background(float t) {
  vec3 x = vec3(0.18 + sin(t * 0.21) * 0.12, 0.52 + cos(t * 0.20) * 0.14, 0.84 + sin(t * 0.18 + 1.0) * 0.12);
  vec3 y = vec3(0.78 + cos(t * 0.19) * 0.08, 0.84 + sin(t * 0.22) * 0.07, 0.76 + cos(t * 0.21 + 0.4) * 0.08);
  wash(x, y, vec3(0.36, 0.38, 0.34), vec3(0.0, 0.32, 0.68), uDark ? 0.25 : 0.19);
}

vec2 ribbon(float u, float layer, float t) {
  float y = 0.5 + layer * 0.11
          - sin(u * PI * 1.9 - t * (0.42 - layer * 0.06) + layer * 2.1) * 0.13
          - cos(u * PI * 2.8 + t * 0.24 + layer * 1.3) * 0.04;
  return uSize * vec2(u, y);
}

void foreground(int id, float t) {
  int steps = uGrid.x;
  int ribbons = 2 * steps * uGrid.y;
  if (id < ribbons) {
    float layer = float(id / (2 * steps));
    float s = float(id % steps);
    vec3 tint = palette(layer * 0.3 + t * 0.05);
    if ((id / steps) % 2 == 0) {
      float u = (s + float(gl_VertexID & 1)) / float(steps);
      vec2 top = ribbon(u, layer, t);
      float width = uSize.y * (0.095 + layer * 0.025) * (0.55 + 0.45 * sin(u * PI * 2.2 + t * 0.3 + layer));
      float alpha = uDark ? 0.17 - layer * 0.025 : 0.13 - layer * 0.02;
      // 泛光随缎带的折面移动，扩展同一段的上下边，同时保留原来的抗锯齿边界。
      float shine = 0.5 + 0.5 * cos(u * 12.0 - t * (0.92 - layer * 0.12) + layer * 2.6);
      float gloss = shine * shine * vReveal;
      float spread = min(24.0, uSize.y * 0.10) * vReveal;
      vec2 pixel = band(top, top.y + width, vec4(tint, alpha), 2.7 * spread);
      vRadius = max(0.5, spread * uDpr);
      vGradient = vec2(dot(pixel, uSize) / dot(uSize, uSize), gloss);
    } else {
      curve(ribbon(s / float(steps), layer, t), ribbon((s + 1.0) / float(steps), layer, t),
            0.85, vec4(tint, uDark ? 0.38 : 0.28));
    }
    return;
  }

  int i = id - ribbons;
  vec4 seed = uSeeds[i];
  float drift = fract(seed.y + t * (0.042 + seed.z * 0.032));
  float x = fract(seed.x + t * (0.018 + seed.z * 0.016) + sin(t * 0.7 + float(i) * 2.1) * 0.028);
  vec2 center = uSize * vec2(x, 0.12 + drift * 0.86);
  float angle = t * (0.45 + seed.z * 0.4) * (i % 2 == 0 ? 1.0 : -1.0) + float(i) * 1.2;
  float alpha = sin(drift * PI) * (uDark ? 0.48 : 0.38);
  vShape = PETAL;
  vColor = vec4(palette(seed.z * 0.85), alpha < 0.04 ? 0.0 : alpha);
  vRadius = (1.1 + seed.w * 1.1) * uDpr;
  vOffset = corner * (vec2(2.0, 1.0) * vRadius + 0.5);
  float c = cos(angle), s = sin(angle);
  project(center * uDpr + mat2(c, s, -s, c) * vOffset);
}
