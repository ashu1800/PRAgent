void background(float t) {
  vec3 x = vec3(0.14 + sin(t * 0.28) * 0.14, 0.48 + cos(t * 0.24) * 0.16, 0.84 + sin(t * 0.21 + 1.4) * 0.14);
  vec3 y = vec3(0.78 + cos(t * 0.22) * 0.10, 0.84 + sin(t * 0.27) * 0.08, 0.76 + cos(t * 0.25 + 0.7) * 0.10);
  wash(x, y, vec3(0.36, 0.38, 0.36), vec3(0.0, 0.30, 0.64), uDark ? 0.28 : 0.23);
}

void foreground(int id, float t) {
  float u = float(id % uGrid.x) / float(uGrid.x - 1);
  float d = float(id / uGrid.x) / float(uGrid.y - 1);
  float wave = sin(u * PI * 2.2 - t * 0.62 + d * 2.6) * 0.66
             + cos(u * PI * 1.45 + t * 0.44 - d * 1.9) * 0.34;
  vec2 center = uSize * vec2(0.5 + (u - 0.5) * (1.06 + d * 0.26),
                             0.36 + d * 0.6 - wave * 0.22 * (0.56 + d * 0.56));
  float crest = (wave + 1.0) * 0.5;
  float depth = 0.22 + sin(d * PI * 0.92 + 0.1) * 0.78;
  float edge = min(1.0, min(u, 1.0 - u) * 5.0 + 0.38);
  float alpha = (uDark ? 0.62 : 0.50) * depth * (0.28 + crest * 0.78) * edge;
  float phase = u * 0.95 + d * 0.14 - t * 0.085 + wave * 0.08;
  float radius = (0.68 + d * 0.46) * (0.72 + crest * 0.48);
  // 三维波面由远及近绘制，绕横轴倾斜后透视投影。波峰同时改变高度和景深。
  float swell = wave + 0.14 * sin(u * 14.0 + d * 4.1 + t * 0.45);
  vec3 point = vec3((u - 0.5) * 3.12, swell * 0.45, (0.5 - d) * 1.70);
  float pitch = 0.79 + 0.065 * sin(t * 0.29);
  float c = cos(pitch), s = sin(pitch);
  point.yz = mat2(c, -s, s, c) * point.yz;
  float scale = 1.0 / (2.36 + point.z);
  vec2 screen = vec2(0.5, 0.60) + vec2(point.x, -point.y) * scale;
  center = mix(center, uSize * screen, vReveal);
  float glint = bell((swell - 0.68) * 4.8);
  vec3 tint = mix(palette(phase), vec3(0.77, 1.0, 1.0), vReveal * glint * (uDark ? 0.57 : 0.11));
  radius *= mix(1.0, scale * 2.25, vReveal);
  alpha *= mix(1.0, 0.76 + 0.29 * d + 0.25 * glint, vReveal);
  // 平滑淡出替代 0.04 硬截断，消除波峰边缘粒子闪烁。
  circle(center, radius, vec4(tint, alpha * smoothstep(0.0, 0.08, alpha)));
}
