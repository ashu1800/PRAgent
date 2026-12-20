#version 300 es
precision highp float;

uniform vec2 uSize;
uniform float uDpr;
uniform float uTime;
uniform ivec2 uGrid;
uniform vec3 uPalette[5];
uniform bool uDark;
uniform bool uMask;

out vec2 vOffset;
flat out float vRadius;
flat out vec4 vColor;
flat out int vIndex;

vec3 palette(float phase) {
  float p = fract(phase) * 5.0;
  int i = int(p);
  return mix(uPalette[i], uPalette[(i + 1) % 5], smoothstep(0.0, 1.0, fract(p)));
}

void main() {
  // 每个实例用四个顶点生成一个矩形，不上传逐帧顶点或粒子数组。
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  vIndex = gl_InstanceID;
  if (uMask) {
    gl_Position = vec4(corner, 0.0, 1.0);
    vOffset = 0.5 - corner * 0.5;
    return;
  }

  float t = uTime;
  vec2 center;
  if (vIndex < 3) {
    // 先画三个径向光晕，尺寸和轨迹与 Canvas 2D 一致。
    vec2 origin;
    float phase;
    if (vIndex == 0) {
      origin = vec2(0.14 + sin(t * 0.28) * 0.14, 0.78 + cos(t * 0.22) * 0.10);
      phase = 0.0;
    } else if (vIndex == 1) {
      origin = vec2(0.48 + cos(t * 0.24) * 0.16, 0.84 + sin(t * 0.27) * 0.08);
      phase = 0.30;
    } else {
      origin = vec2(0.84 + sin(t * 0.21 + 1.4) * 0.14, 0.76 + cos(t * 0.25 + 0.7) * 0.10);
      phase = 0.64;
    }
    center = origin * uSize;
    vRadius = max(uSize.x * (vIndex == 1 ? 0.38 : 0.36), uSize.y * 1.1) * uDpr;
    vColor = vec4(palette(phase + t * 0.06), uDark ? 0.28 : 0.23);
  } else {
    int id = vIndex - 3;
    float u = float(id % uGrid.x) / float(uGrid.x - 1);
    float d = float(id / uGrid.x) / float(uGrid.y - 1);
    const float pi = 3.14159265;
    float wave = sin(u * pi * 2.2 - t * 0.62 + d * 2.6) * 0.66
               + cos(u * pi * 1.45 + t * 0.44 - d * 1.9) * 0.34;
    center = uSize * vec2(0.5 + (u - 0.5) * (1.06 + d * 0.26),
                          0.36 + d * 0.6 - wave * 0.22 * (0.56 + d * 0.56));
    float crest = (wave + 1.0) * 0.5;
    float depth = 0.22 + sin(d * pi * 0.92 + 0.1) * 0.78;
    float edge = min(1.0, min(u, 1.0 - u) * 5.0 + 0.38);
    float alpha = (uDark ? 0.62 : 0.50) * depth * (0.28 + crest * 0.78) * edge;
    float phase = u * 0.95 + d * 0.14 - t * 0.085 + wave * 0.08;
    vColor = vec4(palette(phase), alpha < 0.04 ? 0.0 : alpha);
    vRadius = (0.68 + d * 0.46) * (0.72 + crest * 0.48) * uDpr;
  }

  // 用实际位图尺寸投影，在非整数缩放时也保留亚像素位置。
  vOffset = corner * (vRadius + 0.5);
  vec2 uv = (center * uDpr + vOffset) / floor(uSize * uDpr + 0.5);
  gl_Position = vec4((uv * 2.0 - 1.0) * vec2(1.0, -1.0), 0.0, 1.0);
}
