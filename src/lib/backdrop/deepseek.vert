void background(float t) {
  vec3 x = vec3(0.22 + sin(t * 0.32) * 0.12, 0.54 + cos(t * 0.28) * 0.14, 0.84 + sin(t * 0.24 + 0.9) * 0.10);
  vec3 y = vec3(0.80 + cos(t * 0.25) * 0.06, 0.88 + sin(t * 0.22) * 0.05, 0.76 + cos(t * 0.27) * 0.07);
  wash(x, y, vec3(0.35, 0.38, 0.32), vec3(0.0, 0.28, 0.58), uDark ? 0.25 : 0.19);
}

// 线段端点和脉冲共用谐波函数。各分量依次为振幅、频率、速度和基线高度。
const vec4 waves[3] = vec4[3](vec4(0.14, 2.6, 1.05, 0.54), vec4(0.10, 3.4, -0.82, 0.66), vec4(0.08, 1.9, 0.64, 0.78));
vec2 signalPoint(int i, float u, float t) {
  vec4 wave = waves[i];
  float phase = u * PI * 2.0 * wave.y;
  float envelope = 0.42 + sin(u * PI) * 0.58;
  float carrier = sin(phase - t * wave.z + float(i) * 1.4) * 0.74 + cos(phase * 0.48 + t * 0.5) * 0.26;
  return uSize * vec2(u, wave.w - wave.x * carrier * envelope);
}

// 相机前方的悬浮物随海流上升，近处速度和尺寸随透视除法一起变化。
void plankton(vec4 seed, float t) {
  float rise = fract(seed.y + t * (0.018 + 0.026 * seed.w));
  float z = 1.0 + 2.6 * seed.z + 0.14 * sin(t * 0.32 + seed.w * 12.0);
  vec2 drift = noiseAt(vec2(seed.x * 4.0 + 0.09 * t, rise * 3.0 - 0.07 * t)).rg - 0.5;
  vec2 p = vec2(seed.x - 0.5, 0.5 - rise) * (1.25 + 2.6 * seed.z) + drift * 0.14;
  vec2 center = uSize * (vec2(0.5, 0.57) + p / z);
  float alpha = sin(PI * rise) * (uDark ? 0.78 : 0.56) * vReveal / z;
  vec3 tint = uDark ? vec3(0.56, 0.98, 1.0) : vec3(0.04, 0.44, 0.96);
  circle(center, (1.15 + 0.95 * seed.w) / z, vec4(tint, alpha));
}

void foreground(int id, float t) {
  float gridAlpha = uDark ? 0.16 : 0.12;
  if (id < 9) {
    float d = float(id) / 8.0;
    float y = uSize.y * (0.34 + d * d * 0.66);
    segment(vec2(0.0, y), vec2(uSize.x, y), 0.75, vec4(palette(0.15 + d * 0.35), gridAlpha * (0.28 + d * 0.72)));
    return;
  }
  if (id < 32) {
    float u = (float(id - 11) + fract(t * 0.18)) / 18.0 - 0.5;
    vec3 rgb = uDark ? vec3(96, 165, 250) : vec3(56, 98, 235);
    segment(uSize * vec2(0.5 + u * 0.72, 0.34), uSize * vec2(0.5 + u * 1.48, 1.0),
            0.75, vec4(rgb / 255.0, gridAlpha * 0.85));
    return;
  }

  int steps = uGrid.x;
  int signals = 32 + uGrid.y * (steps + 4);
  if (id >= signals) {
    plankton(uSeeds[id - signals], t);
    return;
  }
  int i = (id - 32) / (steps + 4);
  int s = (id - 32) % (steps + 4);
  float layer = float(i);
  vec3 tint = palette(vec3(0.05, 0.36, 0.66)[i] + t * 0.05);
  float travel = t * (0.095 + layer * 0.022) + layer * 0.27;
  if (s < steps) {
    float alpha = uDark ? 0.56 - layer * 0.12 : 0.44 - layer * 0.09;
    vec2 a = signalPoint(i, float(s) / float(steps), t);
    vec2 b = signalPoint(i, float(s + 1) / float(steps), t);
    vec2 p = corner.x < 0.0 ? a : b;
    float tail = fract(2.0 * (travel - p.x / uSize.x));
    float beam = bell(tail * 4.0) + bell((1.0 - tail) * 24.0);
    vShape = TRACE;
    vColor = vec4(tint, alpha);
    vGradient.x = beam * vReveal;
    vRadius = 0.5 * vec3(1.35, 1.05, 0.9)[i] * uDpr;
    vOffset = vec2(0.0, corner.y * (vRadius + 0.5 + 5.0 * uDpr * vReveal));
    project(p * uDpr + vec2(0.0, vOffset.y * length(b - a) / (b.x - a.x)));
    return;
  }
  int pulse = s - steps;
  float u = fract(travel + float(pulse / 2) * 0.5);
  vec2 p = signalPoint(i, u, t);
  if (pulse % 2 == 0) {
    halo(p, 9.5, vec4(tint, uDark ? 0.85 : 0.72), vec2(0.35, 0.28));
  } else {
    vec3 core = uDark ? vec3(224, 242, 254) : vec3(37, 99, 235);
    circle(p, 1.9, vec4(core / 255.0, 1.0));
  }
}
