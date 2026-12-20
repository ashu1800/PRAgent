void background(float t) {
  vec3 x = vec3(0.14 + sin(t * 0.20) * 0.12, 0.52 + cos(t * 0.18) * 0.16, 0.86 + sin(t * 0.23 + 1.5) * 0.10);
  vec3 y = vec3(0.74 + cos(t * 0.18) * 0.08, 0.80 + sin(t * 0.22) * 0.08, 0.72 + cos(t * 0.19 + 0.6) * 0.08);
  wash(x, y, vec3(0.36, 0.42, 0.35), vec3(0.05, 0.36, 0.72), uDark ? 0.28 : 0.20);
}

// 星点和连线端点共用位置与闪烁强度。
vec3 star(int i, float t) {
  vec3 seed = uSeeds[i].xyz;
  float x = seed.x + sin(t * (0.14 + seed.z * 0.12) + float(i) * 1.9) * 0.025;
  float y = 0.24 + seed.y * 0.66 + cos(t * (0.18 + seed.z * 0.14) + float(i) * 1.3) * 0.045;
  float twinkle = 0.28 + 0.72 * (0.5 + 0.5 * sin(t * (0.9 + seed.z * 1.4) + float(i) * 3.1));
  return vec3(uSize * vec2(x, y), twinkle);
}

void foreground(int id, float t) {
  const int links = PARTICLE_COUNT * (PARTICLE_COUNT - 1) / 2;
  if (id < links) {
    // 按三角数还原一对不重复的星点序号，距离过远时直接裁掉整个实例。
    int j = int(floor((sqrt(8.0 * float(id) + 1.0) + 1.0) * 0.5));
    int i = id - j * (j - 1) / 2;
    vec3 a = star(i, t);
    vec3 b = star(j, t);
    float limit = clamp(uSize.x * 0.11, 92.0, 138.0);
    float fade = (1.0 - distance(a.xy, b.xy) / limit) * min(a.z, b.z);
    float alpha = fade * (uDark ? 0.32 : 0.24);
    if (alpha < 0.03) {
      gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
      return;
    }
    segment(a.xy, b.xy, 0.65, vec4(palette(uSeeds[i].x * 0.85 + t * 0.05), alpha));
    return;
  }

  int i = (id - links) / 2;
  vec3 node = star(i, t);
  vec3 tint = palette(uSeeds[i].x * 0.85 + t * 0.05);
  float radius = 0.85 + uSeeds[i].w * 1.25;
  if ((id - links) % 2 == 0) {
    float alpha = node.z * (uDark ? 0.56 : 0.42);
    halo(node.xy, radius * 5.2, vec4(tint, alpha), vec2(0.5, alpha * 0.5));
  } else {
    vec3 core = uDark ? vec3(245, 240, 255) / 255.0 : tint;
    circle(node.xy, radius, vec4(core, node.z * (uDark ? 0.90 : 0.78)));
  }
}
