// 细纤维固定在纸面，缓慢变化的是纸张透光率。两组错向的纹理不随帧随机刷新。
vec4 illuminate(vec2 uv, float t) {
  vec2 paper = uv * uSize;
  vec2 p = paper / uSize.y;
  vec2 pulp = noiseAt(paper * 0.069).rg - 0.5;
  vec2 grain = noiseAt(paper * 0.92 + 0.48 * pulp).ba - 0.5;
  vec2 fiber = mat2(0.97, 0.24, -0.24, 0.97) * paper;
  float threads = noiseAt(fiber * vec2(0.083, 0.71) + pulp).g
                + noiseAt(paper * vec2(0.64, 0.057) - pulp).b - 1.0;
  vec2 drift = noiseAt(p * 2.7 + vec2(0.08, -0.13) * t).ra - 0.5;
  float phase = 0.47 * t + 2.1 * drift.x;
  float tooth = dot(grain, vec2(0.70 + 0.30 * sin(phase), 0.30 * cos(phase)));
  // 低 DPR 或降采样时衰减高频纸纹幅度，避免超过奈奎斯特采样率引起闪烁。
  float detailFade = smoothstep(0.75, 1.35, uDpr);
  float textureLight = (0.095 * tooth + 0.038 * threads) * detailFade + 0.042 * pulp.x + 0.035 * drift.y;

  vec2 sun = vec2(0.78 + 0.12 * sin(t * 0.16), 0.55 + 0.13 * cos(t * 0.21));
  vec2 delta = (uv - sun) * vec2(2.9, 1.8) + drift * 0.09;
  float warmth = exp2(-3.8 * dot(delta, delta));
  vec4 base = washColor(drift * 0.10);
  vec3 clay = uDark ? vec3(0.94, 0.53, 0.28) : vec3(0.79, 0.40, 0.19);
  base = layer(base, clay, 0.062 + textureLight);
  vec3 gold = uDark ? vec3(1.0, 0.73, 0.42) : vec3(1.0, 0.78, 0.43);
  return layer(base, gold, warmth * (0.20 + 0.07 * drift.x) + 0.3 * textureLight);
}
