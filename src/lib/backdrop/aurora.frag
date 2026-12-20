#version 300 es
precision highp float;
precision highp int;

uniform bool uMask;
in vec2 vOffset;
flat in float vRadius;
flat in vec4 vColor;
flat in int vIndex;
out vec4 color;

void main() {
  if (uMask) {
    // 对合成后的整层渐隐，避免重叠的光晕在顶部露出接缝。
    float y = vOffset.y;
    float fade = y < 0.18 ? y * 2.0 : y < 0.42
      ? mix(0.36, 0.92, (y - 0.18) / 0.24)
      : mix(0.92, 1.0, (y - 0.42) / 0.58);
    color = vec4(fade);
    return;
  }

  float distancePx = length(vOffset);
  float coverage;
  if (vIndex < 3) {
    float r = min(distancePx / vRadius, 1.0);
    coverage = r < 0.5 ? 1.0 - 1.12 * r : 0.88 * (1.0 - r);
  } else {
    // 以一个物理像素过渡圆点边缘，不需要为整张画布开启 MSAA。
    coverage = clamp(vRadius + 0.5 - distancePx, 0.0, 1.0);
  }
  float alpha = vColor.a * coverage;
  color = vec4(vColor.rgb * alpha, alpha);
}
