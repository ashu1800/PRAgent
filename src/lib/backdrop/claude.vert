void background(float t) {
  vec3 x = vec3(0.18 + sin(t * 0.22) * 0.10, 0.56 + cos(t * 0.17) * 0.12, 0.86 + sin(t * 0.20 + 1.1) * 0.08);
  vec3 y = vec3(0.80 + cos(t * 0.19) * 0.07, 0.86 + sin(t * 0.21) * 0.06, 0.72 + cos(t * 0.18) * 0.08);
  wash(x, y, vec3(0.34, 0.38, 0.30), vec3(0.05, 0.38, 0.72), uDark ? 0.24 : 0.18);
}

vec2 contour(float u, float d, float t) {
  float ridge = sin(u * PI * 2.1 + t * 0.34 + d * 2.3) * 0.55
              + cos(u * PI * 3.4 - t * 0.22 + d * 3.1) * 0.25
              + sin(u * PI * 1.1 - t * 0.16 - d * 1.4) * 0.20;
  return uSize * vec2(u, 0.34 + d * 0.62 - ridge * (0.10 + d * 0.075));
}

void foreground(int id, float t) {
  int lines = uGrid.x * uGrid.y;
  if (id < lines) {
    float d = float(id / uGrid.x) / float(uGrid.y - 1);
    float s = float(id % uGrid.x);
    float steps = float(uGrid.x);
    float alpha = (uDark ? 0.34 : 0.27) * (0.32 + sin(d * PI * 0.92 + 0.12) * 0.68);
    curve(contour(s / steps, d, t), contour((s + 1.0) / steps, d, t),
            0.85 + sin(d * PI) * 0.65, vec4(palette(d * 0.7 + t * 0.045), alpha));
    return;
  }

  int i = id - lines;
  vec3 seed = uSeeds[i].xyz;
  float x = fract(seed.x + t * (0.008 + seed.z * 0.009) + sin(t * 0.4 + float(i)) * 0.015);
  float y = fract(seed.y - t * (0.016 + seed.z * 0.014)) * 0.82 + 0.14;
  float pulse = 0.5 + 0.5 * sin(t * (1.1 + seed.z * 1.2) + float(i) * 2.1);
  float alpha = (uDark ? 0.48 : 0.36) * (0.25 + pulse * 0.75);
  circle(uSize * vec2(x, y), 0.9 + seed.z * 1.1, vec4(palette(seed.z * 0.8 + 0.1), alpha));
}
