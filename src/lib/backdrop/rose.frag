vec4 illuminate(vec2 uv, float t) {
  vec2 p = vec2(uv.x * uSize.x / uSize.y, uv.y);
  vec2 fold = noiseAt(p * vec2(0.86, 1.8) + vec2(-0.12, 0.06) * t).rg - 0.5;
  float wave = sin(uv.x * 5.8 - t * 0.42 + fold.x * 1.5);
  vec2 flow = vec2(fold.x + 0.32 * wave, fold.y - 0.53 * wave);
  vec4 base = washColor(flow * 0.43);
  float h = uv.y - 0.67 + 0.27 * flow.y;
  vec3 blush = uDark ? vec3(0.96, 0.20, 0.40) : vec3(0.87, 0.20, 0.39);
  vec3 apricot = uDark ? vec3(1.0, 0.58, 0.43) : vec3(1.0, 0.63, 0.39);
  float turning = 0.5 + 0.5 * sin(uv.x * 9.0 - t * 0.51 + flow.x);
  return layer(base, mix(blush, apricot, turning), bell(h * 3.25) * (uDark ? 0.24 : 0.16));
}

// 按到折面的距离解析计算两种散射半径，避免离屏模糊和额外全屏绘制。
vec4 silk() {
  float f = clamp(vGradient.x, 0.0, 1.0);
  float a = vColor.a;
  // 用 C1 连续 smoothstep 替代分段线性三元分支，消除绸带折痕带。
  float alpha = mix(0.02, a, smoothstep(0.0, 0.32, f));
  alpha = mix(alpha, a * 1.15, smoothstep(0.32, 0.68, f));
  alpha = mix(alpha, 0.02, smoothstep(0.68, 1.0, f));
  float inside = clamp(min(vOffset.x, vOffset.y) + 0.5, 0.0, 1.0);
  float gloss = vGradient.y;
  float across = vOffset.x / max(vOffset.x + vOffset.y, 0.5);
  float fold = bell((across - 0.18 - 0.5 * gloss) * 5.0);
  alpha = inside * (alpha + vReveal * 0.09 + 0.28 * fold * gloss);
  float r = vOffset.x / vRadius;
  float bloom = gloss * (0.24 * bell(r) + 0.36 * bell(r * 4.8));
  vec3 light = uDark ? vec3(1.0, 0.68, 0.64) : vec3(1.0, 0.35, 0.46);
  vec3 silkTint = mix(vColor.rgb, light, gloss * fold);
  return mix(vec4(silkTint * alpha, alpha), vec4(light, 1.0), bloom * (uDark ? 1.0 : 0.68));
}
