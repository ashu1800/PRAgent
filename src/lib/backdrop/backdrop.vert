uniform ivec2 uGrid;
uniform vec3 uPalette[STOP_COUNT];
#if PARTICLE_COUNT > 0
uniform vec4 uSeeds[PARTICLE_COUNT];
#endif

out float vY;
flat out float vReveal;
flat out vec3 vGlowScale;
out vec3 vGlowX;
out vec3 vGlowY;
flat out mat3 vTint;
out vec2 vOffset;
flat out float vRadius;
flat out vec4 vColor;
flat out int vShape;
out vec2 vGradient;

vec2 corner;
vec2 bitmap;

vec3 palette(float phase) {
  float p = fract(phase) * float(STOP_COUNT);
  int i = int(p) % STOP_COUNT;
  return mix(uPalette[i], uPalette[(i + 1) % STOP_COUNT], smoothstep(0.0, 1.0, fract(p)));
}

// 三个光晕的轨迹和调色只算在顶点上，插值以半径为单位的偏移。
void wash(vec3 x, vec3 y, vec3 widths, vec3 phases, float opacity) {
  vec2 uv = corner * vec2(0.5, -0.5) + 0.5;
  vec2 pixel = uv * bitmap / uDpr;
  vec3 radii = max(uSize.x * widths, uSize.y * 1.1);
  vGlowScale = uSize.y / radii;
  vOffset = uv;
  vGlowX = (pixel.x - x * uSize.x) / radii;
  vGlowY = (pixel.y - y * uSize.y) / radii;
  phases += uTime * 0.06;
  vTint = mat3(palette(phases.x), palette(phases.y), palette(phases.z));
  vY = uv.y;
  vShape = WASH;
  vColor = vec4(0.0, 0.0, 0.0, opacity);
  gl_Position = vec4(corner, 0.0, 1.0);
}

// 输入为物理像素，按实际位图尺寸投影，保留非整数缩放下的亚像素位置。
void project(vec2 pixel) {
  vec2 uv = pixel / bitmap;
  vY = uv.y;
  gl_Position = vec4((uv * 2.0 - 1.0) * vec2(1.0, -1.0), 0.0, 1.0);
}

void circle(vec2 center, float radius, vec4 color) {
  vShape = DOT;
  vColor = color;
  vRadius = radius * uDpr;
  vOffset = corner * (vRadius + 0.5);
  project(center * uDpr + vOffset);
}

void halo(vec2 center, float radius, vec4 color, vec2 stop) {
  circle(center, radius, color);
  vShape = HALO;
  vGradient = stop;
}

// 用窄矩形绘制线段，避免硬件线宽限制及开启整屏 MSAA。
void stroke(vec2 a, vec2 b, vec2 axis, float width, vec4 color) {
  vShape = LINE;
  vColor = color;
  vRadius = 0.5 * width * uDpr;
  vOffset = vec2(0.0, corner.y * (vRadius + 0.5));
  project((corner.x < 0.0 ? a : b) * uDpr + axis * vOffset.y);
}

void segment(vec2 a, vec2 b, float width, vec4 color) {
  vec2 delta = b - a;
  vec2 normal = vec2(-delta.y, delta.x) / max(length(delta), 0.0001);
  stroke(a, b, normal, width, color);
}

// 曲线沿 x 递增，相邻段用同一条竖边拼接。按斜率补偿宽度，避免转折处漏像素。
void curve(vec2 a, vec2 b, float width, vec4 color) {
  stroke(a, b, vec2(0.0, length(b - a) / max(b.x - a.x, 0.0001)), width, color);
}

// 相邻曲面共享端点，沿上下边各留半个物理像素做抗锯齿。
vec2 band(vec2 top, float bottom, vec4 color, float padding) {
  float margin = padding + 0.5 / uDpr;
  float y = corner.y < 0.0 ? top.y - margin : bottom + margin;
  vec2 pixel = vec2(top.x, y);
  vShape = BAND;
  vColor = color;
  vOffset = vec2(y - top.y, bottom - y) * uDpr;
  project(pixel * uDpr);
  return pixel;
}

void background(float t);
void foreground(int id, float t);

void main() {
  corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  bitmap = floor(uSize * uDpr + 0.5);
  // 首帧与 2D 画布对齐，之后按播放时间渐入。减少动态效果时仍然只画一帧。
  vReveal = smoothstep(START_TIME, START_TIME + 0.8, uTime);
  if (gl_InstanceID == 0) background(uTime);
  else foreground(gl_InstanceID - 1, uTime);
}
