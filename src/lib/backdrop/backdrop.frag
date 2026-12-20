in float vY;
flat in float vReveal;
flat in vec3 vGlowScale;
in vec3 vGlowX;
in vec3 vGlowY;
flat in mat3 vTint;
in vec2 vOffset;
flat in float vRadius;
flat in vec4 vColor;
flat in int vShape;
in vec2 vGradient;
out vec4 color;

float opacity() {
  float a = vColor.a;
#ifndef AURORA
  if (vShape == LINE) {
    // 细线的最大覆盖率受物理线宽约束。
    return a * clamp(vRadius + 0.5 - abs(vOffset.y), 0.0, min(2.0 * vRadius, 1.0));
  }
#endif
#if defined(DEEPSEEK) || defined(FOREST) || defined(DUSK)
  if (vShape == HALO) {
    float r = min(length(vOffset) / vRadius, 1.0);
    return r < vGradient.x ? mix(a, vGradient.y, r / vGradient.x)
                           : vGradient.y * (1.0 - r) / (1.0 - vGradient.x);
  }
#endif
#ifdef FOREST
  if (vShape == BAND) {
    float f = clamp(vGradient.x, 0.0, 1.0);
    float alpha = f < 0.55 ? mix(a * 1.25, a, f / 0.55) : mix(a, 0.02, (f - 0.55) / 0.45);
    return alpha * clamp(min(vOffset.x, vOffset.y) + 0.5, 0.0, 1.0);
  }
#endif
#ifdef ROSE
  if (vShape == PETAL) {
    // 花瓣长短轴比为 2:1，沿椭圆法线保留一个物理像素的过渡。
    vec2 q = vOffset * vec2(0.5, 1.0);
    float r = length(q);
    float scale = length(q * vec2(0.5, 1.0)) / max(r, 0.001);
    return a * clamp((vRadius - r) / max(scale, 0.5) + 0.5, 0.0, 1.0);
  }
#endif
  return a * clamp(vRadius + 0.5 - length(vOffset), 0.0, 1.0);
}

// 偏移按画布高度归一化，光晕、光束和纹理统一在预乘透明度下合成。
vec4 washColor(vec2 offset) {
  vec3 x = vGlowX + offset.x * vGlowScale * vReveal;
  vec3 y = vGlowY + offset.y * vGlowScale * vReveal;
  vec3 r = min(sqrt(x * x + y * y), 1.0);
  vec3 a = max(1.0 - 1.12 * r, 0.88 * (1.0 - r)) * vColor.a;
  vec3 weights = a * vec3((1.0 - a.y) * (1.0 - a.z), 1.0 - a.z, 1.0);
  return vec4(vTint * weights, weights.x + weights.y + weights.z);
}

vec4 layer(vec4 base, vec3 tint, float strength) {
  return mix(base, vec4(tint, 1.0), clamp(strength * vReveal, 0.0, 1.0));
}

vec4 illuminate(vec2 uv, float t);
#ifdef ROSE
vec4 silk();
#endif

void main() {
  float fade = vY < 0.18 ? vY * 2.0 : vY < 0.42
    ? mix(0.36, 0.92, (vY - 0.18) / 0.24)
    : mix(0.92, 1.0, (vY - 0.42) / 0.58);

  if (vShape == WASH) {
    color = fade * (vReveal > 0.0 ? illuminate(vOffset, uTime) : washColor(vec2(0.0)));
    return;
  }

#ifdef ROSE
  if (vShape == BAND) {
    color = fade * silk();
    return;
  }
#endif
#ifdef DEEPSEEK
  if (vShape == TRACE) {
    float core = clamp(vRadius + 0.5 - abs(vOffset.y), 0.0, min(2.0 * vRadius, 1.0));
    float trail = vGradient.x;
    float glow = bell(vOffset.y / (2.4 * uDpr)) * (0.09 * vReveal + 0.23 * trail);
    float alpha = fade * min(1.0, (vColor.a + 0.28 * trail) * core + glow);
    vec3 tip = uDark ? vec3(0.70, 1.0, 1.0) : vec3(0.0, 0.32, 0.92);
    color = vec4(mix(vColor.rgb, tip, trail * 0.80) * alpha, alpha);
    return;
  }
#endif
  float alpha = fade * opacity();
  color = vec4(vColor.rgb * alpha, alpha);
}
