precision highp float;
precision highp int;

uniform vec2 uSize;
uniform float uDpr;
uniform float uTime;
uniform bool uDark;
uniform highp sampler2D uNoise;

// 坐标以噪声格为单位，格内平滑插值，随时间连续滚动。
vec4 noiseAt(vec2 p) {
  vec2 f = fract(p);
  vec2 uv = floor(p) + f * f * (3.0 - 2.0 * f) + 0.5;
  return textureLod(uNoise, uv / NOISE_SIZE, 0.0);
}

float bell(float x) {
  return exp2(-x * x);
}

#ifdef FOREST
// 阵风沿水平方向传递，雾层、林隙透光和萤火在相同位置采样相同的位移。
vec2 windAt(vec2 uv, float t) {
  vec2 p = uv * vec2(3.8, 1.6) - vec2(0.36, 0.08) * t;
  vec2 gust = noiseAt(p).rg - 0.5;
  vec2 swirl = noiseAt(p * 2.1 + gust + vec2(0.0, 0.25 * t)).ba - 0.5;
  return gust * 0.13 + swirl * 0.048;
}
#endif

const float PI = 3.14159265;
const int WASH = 0;
const int DOT = 1;
const int LINE = 2;
const int HALO = 3;
const int BAND = 4;
const int PETAL = 5;
const int TRACE = 6;
