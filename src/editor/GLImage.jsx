import { memo, useRef, useEffect, useLayoutEffect, useCallback, useSyncExternalStore } from "react";
import {
  compileAdjust, isDefaultAdjust, needsGuides, computeGuides, DEHAZE_T_MIN, DEHAZE_OMEGA,
} from "../../electron/colorAdjust.mjs";
import { autoStraightenAngle } from "../../electron/autoStraighten.mjs";
import {
  isEmptyStamp, applyStampToRGBBuffer, setStrokeCacheSink, packStrokeEntry,
  areStrokesCached, restoreStrokeCache, stampPending,
} from "../../electron/stampTool.mjs";
import {
  setNeuralEnabled, takeNeuralJobs, putNeuralResult, setAsyncFill, takeFillJobs, putFillResult,
  fillsInProgress, inpaint,
} from "../../electron/removeTool.mjs";
import { isEmptyRedEye, applyRedEyeToRGBBuffer, mapRedEye } from "../../electron/redEyeTool.mjs";
import {
  isDefaultMaskAdjust, compileMaskAdjust, maskNeedsGuides, maskGeomKey,
  rasterizeMaskAlpha, packMaskRGBA, maskTexSize,
} from "../../electron/maskTool.mjs";
import { NATIVE, getCachedImage, loadImage, setDrainFillJobs, downsampleSmooth } from "../utils/photoUtils.js";

/* ============================================================
   GLImage — WebGL-backed drop-in replacement for a plain <img>.
   Renders the same bitmap `<img>` would, but through a shader that
   applies the live tone/color adjustment (see electron/colorAdjust.mjs
   for the CPU twin these uniforms are compiled from). Sized and
   positioned purely by CSS (className/style), exactly like the <img>
   it replaces — the parent .imgspace transform math is untouched.
   ============================================================ */
const GL_VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/* Live-paint budget: total brush DABS across every stroke on the photo
   (not stroke count) — a stroke is a path of small circular dabs, so this
   caps at, e.g., ~6 medium strokes rather than 64 clicks. GLImage recomposites
   the whole stamp list on the CPU on every change (see below), so this bound
   keeps that recomposite cheap enough to stay smooth while painting; the CPU
   export path has no such limit. Enforced at paint time (StampOverlay). */
const MAX_STAMP_DABS = 300;

const GL_FRAG = `
// highp, not mediump: this shader round-trips through pow() twice
// (sRGB<->linear, see below) — on genuine mediump precision (~10-bit
// mantissa) that round-trip alone can band visibly, especially in
// shadow detail where the sRGB curve is steepest. Desktop GPUs (this is
// an Electron app, not a mobile WebView) reliably implement highp in
// fragment shaders even though the GLSL ES spec only guarantees it in
// vertex shaders.
precision highp float;
uniform sampler2D u_tex;
// guide planes (colorAdjust.mjs computeGuides): r = fine base, g = mid
// base, b = coarse base, a = smoothed dark channel (sRGB-encoded linear).
// Same extent as u_tex, LINEAR-filtered — the GPU twin of sampleGuide().
uniform sampler2D u_guide;
uniform float u_useGuide;
// white balance as one 3×3 on linear sRGB: pv 1's per-channel gains are
// its diagonal, pv 2's is the Bradford white-balance matrix
uniform mat3 u_wbMat;
uniform float u_satGain;
uniform float u_exposureGain;
uniform float u_contrastAmt;
uniform float u_highlightGain;
uniform float u_shadowGain;
uniform float u_whiteShift;
uniform float u_blackShift;
uniform float u_pv;
uniform float u_vibrance, u_textureAmt, u_clarityAmt, u_dehazeAmt, u_airlight;
uniform float u_shoulderKnee, u_hiStops, u_shStops, u_contrastS, u_whitesAmt, u_blacksAmt;
uniform sampler2D u_curve;
uniform float u_useCurve;
uniform float u_useHsl;
uniform float u_hslH[8], u_hslS[8], u_hslL[8];
uniform float u_sharpenAmt, u_sharpenMask;
uniform float u_vigAmt, u_vigFeather;
uniform vec4 u_vigBox;   // cx, cy, hx, hy in top-down 0..1 original-image UV
uniform vec2 u_vigRot;   // cos(theta), sin(theta)
uniform vec2 u_vigAspect; // iw/max, ih/max for isotropic rotation
uniform vec4 u_texRect;  // sx/iw, sy/ih, sw/iw, sh/ih (full image = 0,0,1,1)
uniform float u_showClip;
varying vec2 v_uv;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

float smoothstepClamp(float e0, float e1, float x) {
  float t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

/* Standard sRGB (IEC 61966-2-1) transfer function — see
   electron/colorAdjust.mjs's header for why white balance/exposure/
   saturation happen in LINEAR light rather than directly on the
   gamma-encoded texture values, and why contrast/highlights/shadows/
   levels deliberately don't move too. KEEP IN SYNC WITH colorAdjust.mjs
   (srgbToLinear/linearToSrgb/adjustPixel). */
vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow(max((c + 0.055) / 1.055, 0.0), vec3(2.4));
  return mix(lo, hi, step(0.04045, c));
}
vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, 1e-7), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(0.0031308, c));
}
float srgbToLinear1(float c) { return c <= 0.04045 ? c / 12.92 : pow(max((c + 0.055) / 1.055, 0.0), 2.4); }
float linearToSrgb1(float c) { return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(max(c, 1e-7), 1.0 / 2.4) - 0.055; }

// texture + clarity luminance shift (colorAdjust.mjs detailShift)
float detailShift(vec3 c, vec4 gd, float lumIn) {
  float lum = clamp(dot(c, LUMA), 0.0, 1.0);
  float mid = 1.0 - (2.0 * lum - 1.0) * (2.0 * lum - 1.0);
  return u_textureAmt * (lumIn - gd.r) + u_clarityAmt * (lumIn - gd.g) * (0.3 + 0.7 * mid);
}

vec3 rgbToHsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
  float l = 0.5 * (mx + mn);
  float d = mx - mn;
  if (d < 1e-6) return vec3(0.0, 0.0, l);
  float s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn);
  float h;
  if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
  else h = (c.r - c.g) / d + 4.0;
  return vec3(h / 6.0, s, l);
}

float hue2rgb(float p, float q, float t) {
  float x = fract(t);
  if (x < 1.0 / 6.0) return p + (q - p) * 6.0 * x;
  if (x < 0.5) return q;
  if (x < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - x) * 6.0;
  return p;
}

vec3 hslToRgb(vec3 hsl) {
  float h = fract(hsl.x), s = hsl.y, l = hsl.z;
  if (s <= 1e-6) return vec3(l);
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
  float p = 2.0 * l - q;
  return vec3(hue2rgb(p, q, h + 1.0 / 3.0), hue2rgb(p, q, h), hue2rgb(p, q, h - 1.0 / 3.0));
}

// WebGL1-safe constant-index interpolation across the 8 Lightroom hue bands
vec3 sampleHslBand(float h) {
  float t;
  if (h < 30.0 / 360.0) {
    t = h / (30.0 / 360.0);
    return mix(vec3(u_hslH[0], u_hslS[0], u_hslL[0]), vec3(u_hslH[1], u_hslS[1], u_hslL[1]), t);
  } else if (h < 60.0 / 360.0) {
    t = (h - 30.0 / 360.0) / (30.0 / 360.0);
    return mix(vec3(u_hslH[1], u_hslS[1], u_hslL[1]), vec3(u_hslH[2], u_hslS[2], u_hslL[2]), t);
  } else if (h < 120.0 / 360.0) {
    t = (h - 60.0 / 360.0) / (60.0 / 360.0);
    return mix(vec3(u_hslH[2], u_hslS[2], u_hslL[2]), vec3(u_hslH[3], u_hslS[3], u_hslL[3]), t);
  } else if (h < 180.0 / 360.0) {
    t = (h - 120.0 / 360.0) / (60.0 / 360.0);
    return mix(vec3(u_hslH[3], u_hslS[3], u_hslL[3]), vec3(u_hslH[4], u_hslS[4], u_hslL[4]), t);
  } else if (h < 240.0 / 360.0) {
    t = (h - 180.0 / 360.0) / (60.0 / 360.0);
    return mix(vec3(u_hslH[4], u_hslS[4], u_hslL[4]), vec3(u_hslH[5], u_hslS[5], u_hslL[5]), t);
  } else if (h < 280.0 / 360.0) {
    t = (h - 240.0 / 360.0) / (40.0 / 360.0);
    return mix(vec3(u_hslH[5], u_hslS[5], u_hslL[5]), vec3(u_hslH[6], u_hslS[6], u_hslL[6]), t);
  } else if (h < 320.0 / 360.0) {
    t = (h - 280.0 / 360.0) / (40.0 / 360.0);
    return mix(vec3(u_hslH[6], u_hslS[6], u_hslL[6]), vec3(u_hslH[7], u_hslS[7], u_hslL[7]), t);
  } else {
    t = (h - 320.0 / 360.0) / (40.0 / 360.0);
    return mix(vec3(u_hslH[7], u_hslS[7], u_hslL[7]), vec3(u_hslH[0], u_hslS[0], u_hslL[0]), t);
  }
}

vec4 finishEffects(vec3 c, vec4 gd, float lumIn, bool useGuide) {
  c = clamp(c, 0.0, 1.0);
  if (useGuide && u_sharpenAmt > 0.0) {
    float det = lumIn - gd.r;
    float mask = u_sharpenMask > 0.0 ? smoothstepClamp(0.01 * u_sharpenMask, 0.09 * u_sharpenMask, abs(det)) : 1.0;
    c = clamp(c + u_sharpenAmt * det * mask, 0.0, 1.0);
  }
  if (u_useCurve > 0.5) {
    float mr = texture2D(u_curve, vec2((c.r * 255.0 + 0.5) / 256.0, 0.5)).a;
    float mg = texture2D(u_curve, vec2((c.g * 255.0 + 0.5) / 256.0, 0.5)).a;
    float mb = texture2D(u_curve, vec2((c.b * 255.0 + 0.5) / 256.0, 0.5)).a;
    c = vec3(
      texture2D(u_curve, vec2((mr * 255.0 + 0.5) / 256.0, 0.5)).r,
      texture2D(u_curve, vec2((mg * 255.0 + 0.5) / 256.0, 0.5)).g,
      texture2D(u_curve, vec2((mb * 255.0 + 0.5) / 256.0, 0.5)).b
    );
  }
  if (u_useHsl > 0.5) {
    vec3 hsl = rgbToHsl(c);
    float satGate = smoothstepClamp(0.0, 0.08, hsl.y);
    if (satGate > 1e-4) {
      vec3 adj = sampleHslBand(hsl.x);
      float nh = hsl.x + adj.x * satGate;
      float ns = clamp(hsl.y * (1.0 + adj.y), 0.0, 1.0);
      float nl = clamp(hsl.z + adj.z * satGate * (1.0 - abs(2.0 * hsl.z - 1.0) * 0.5), 0.0, 1.0);
      c = hslToRgb(vec3(nh, ns, nl));
    }
  }
  if (u_vigAmt != 0.0) {
    vec2 imgUv = u_texRect.xy + vec2(v_uv.x, 1.0 - v_uv.y) * u_texRect.zw;
    vec2 p = imgUv - u_vigBox.xy;
    vec2 ps = p * u_vigAspect;
    vec2 pr = vec2(u_vigRot.x * ps.x - u_vigRot.y * ps.y, u_vigRot.y * ps.x + u_vigRot.x * ps.y);
    vec2 n = pr / max(u_vigBox.zw, vec2(1e-4));
    float dist = length(n);
    float feath = 0.15 + 0.85 * u_vigFeather;
    float vig = smoothstepClamp(0.55, 0.55 + feath, dist);
    if (u_vigAmt < 0.0) c *= 1.0 + u_vigAmt * 0.85 * vig;
    else c += (1.0 - c) * (u_vigAmt * 0.75 * vig);
  }
  c = clamp(c, 0.0, 1.0);
  if (u_showClip > 0.5) {
    if (max(c.r, max(c.g, c.b)) >= 0.996) return vec4(1.0, 0.18, 0.12, 1.0);
    if (min(c.r, min(c.g, c.b)) <= 0.004) return vec4(0.12, 0.45, 1.0, 1.0);
  }
  return vec4(c, 1.0);
}

void main() {
  vec3 tex = texture2D(u_tex, v_uv).rgb;
  vec4 gd = texture2D(u_guide, v_uv);
  bool useGuide = u_useGuide > 0.5;

  vec3 lin = srgbToLinear(tex);
  float lumIn = linearToSrgb1(dot(lin, LUMA));

  if (useGuide && u_dehazeAmt != 0.0) {
    float A = u_airlight;
    float t = max(${DEHAZE_T_MIN.toFixed(6)}, 1.0 - ${DEHAZE_OMEGA.toFixed(6)} * srgbToLinear1(gd.a) / A);
    if (u_dehazeAmt > 0.0) {
      float shGuard = 0.35 + 0.65 * smoothstepClamp(0.0, 0.08, dot(lin, LUMA));
      lin += ((lin - A) / t + A - lin) * (u_dehazeAmt * shGuard);
    } else {
      lin += (A - lin) * (-u_dehazeAmt * 0.5 * (0.4 + 0.6 * (1.0 - t)));
    }
    lin = max(lin, 0.0);
  }

  lin = max(u_wbMat * lin, 0.0);
  lin *= u_exposureGain;

  if (u_vibrance != 0.0) {
    float mx = max(lin.r, max(lin.g, lin.b)), mn = min(lin.r, min(lin.g, lin.b));
    float sat = mx > 0.0 ? (mx - mn) / mx : 0.0;
    float skin = 1.0;
    if (lin.r > lin.g && lin.g >= lin.b && mx - mn > 1e-4) {
      float h = (lin.g - lin.b) / (lin.r - lin.b);
      float skinMask = smoothstepClamp(0.08, 0.24, h) * (1.0 - smoothstepClamp(0.58, 0.80, h));
      skin = 1.0 - 0.55 * skinMask;
    }
    float gain = 1.0 + u_vibrance * (1.0 - sat) * (1.0 - sat) * skin;
    float grayV = dot(lin, LUMA);
    lin = grayV + (lin - grayV) * gain;
  }

  float grayLin = dot(lin, LUMA);
  lin = grayLin + (lin - grayLin) * u_satGain;

  if (useGuide && (u_hiStops != 0.0 || u_shStops != 0.0)) {
    float midLin = srgbToLinear1(gd.g), coarseLin = srgbToLinear1(gd.b);
    float edge = smoothstepClamp(0.05, 0.25, abs(gd.g - gd.b));
    float base = max(1e-4, mix(coarseLin, midLin, 0.25 + 0.45 * edge) * u_exposureGain);
    float lb2 = log2(base);
    float stops = u_hiStops * smoothstepClamp(-2.5, 0.0, lb2) + u_shStops * (1.0 - smoothstepClamp(-6.5, -2.0, lb2));
    lin *= exp2(stops);
  }
  if (u_shoulderKnee < 1.0) {
    float y = dot(lin, LUMA);
    float kn = u_shoulderKnee;
    if (y > kn) lin *= (kn + (1.0 - kn) * (1.0 - exp(-(y - kn) / (1.0 - kn)))) / y;
  }

  vec3 c = linearToSrgb(max(lin, 0.0));

  if (u_pv >= 1.5) {
    // pv 2 tail (colorAdjust.mjs finishPv2)
    if (u_contrastS != 0.0) {
      c = clamp(c, 0.0, 1.0);
      c -= u_contrastS * sin(6.283185307 * c);
    }
    if (useGuide && (u_textureAmt != 0.0 || u_clarityAmt != 0.0)) c += detailShift(c, gd, lumIn);
    if (u_whitesAmt != 0.0 || u_blacksAmt != 0.0) {
      float lum = dot(c, LUMA);
      c += u_whitesAmt * smoothstepClamp(0.45, 1.0, lum) + u_blacksAmt * (1.0 - smoothstepClamp(0.0, 0.55, lum));
    }
    gl_FragColor = finishEffects(c, gd, lumIn, useGuide);
    return;
  }

  c = (c - 0.5) * (1.0 + u_contrastAmt) + 0.5;

  float lumH = dot(c, LUMA);
  float hd = smoothstepClamp(0.35, 1.0, lumH) * u_highlightGain;
  c += hd >= 0.0 ? hd * (1.0 - c) : hd * c;
  float lumS = dot(c, LUMA);
  float sd = (1.0 - smoothstepClamp(0.0, 0.5, lumS)) * u_shadowGain;
  c += sd >= 0.0 ? sd * (1.0 - c) : sd * c;

  if (useGuide && (u_textureAmt != 0.0 || u_clarityAmt != 0.0)) c += detailShift(c, gd, lumIn);

  float lo2 = u_blackShift, hi2 = 1.0 - u_whiteShift;
  c = (c - lo2) / max(0.05, hi2 - lo2);

  gl_FragColor = finishEffects(c, gd, lumIn, useGuide);
}`;

/* Local Adjustment Mask fragment shader (ping-pong FBO pass per mask).
   KEEP IN SYNC WITH applyLocalAdjustPixel in electron/maskTool.mjs. */
const MASK_FRAG = `
precision highp float;
uniform sampler2D u_tex;
uniform sampler2D u_mask;
uniform sampler2D u_guide;
uniform float u_useGuide;
uniform vec4 u_texRect;
uniform float u_expGain;
uniform float u_shoulderKnee;
uniform vec3 u_wb;
uniform float u_satGain;
uniform float u_contrastS;
uniform float u_hiAmt;
uniform float u_shAmt;
uniform float u_whitesAmt;
uniform float u_blacksAmt;
uniform float u_clarityAmt;
uniform float u_dehazeAmt;
uniform float u_overlayAlpha;
uniform float u_showClip;
varying vec2 v_uv;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

float smoothstepClamp(float e0, float e1, float x) {
  float t = clamp((x - e0) / max(1e-6, e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow(max((c + 0.055) / 1.055, 0.0), vec3(2.4));
  return mix(lo, hi, step(0.04045, c));
}
vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, 1e-7), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(0.0031308, c));
}
float srgbToLinear1(float c) { return c <= 0.04045 ? c / 12.92 : pow(max((c + 0.055) / 1.055, 0.0), 2.4); }

void main() {
  vec3 src = texture2D(u_tex, v_uv).rgb;
  vec2 imgUv = u_texRect.xy + vec2(v_uv.x, 1.0 - v_uv.y) * u_texRect.zw;
  vec2 maskUv = vec2(imgUv.x, 1.0 - imgUv.y);
  float m = texture2D(u_mask, maskUv).r;
  vec3 c = src;

  if (m > 0.002) {
    vec3 lin = max(srgbToLinear(src) * u_wb, 0.0);
    if (u_useGuide > 0.5 && u_dehazeAmt != 0.0) {
      float darkLin = srgbToLinear1(texture2D(u_guide, v_uv).a);
      float midLum = dot(lin, LUMA);
      if (u_dehazeAmt > 0.0) {
        float k = 1.0 + u_dehazeAmt * 0.85 * min(1.0, darkLin * 1.4);
        float lift = u_dehazeAmt * 0.04 * (1.0 - smoothstepClamp(0.0, 0.2, midLum));
        lin = max(vec3(0.0), lin * k - lift * 0.4);
      } else {
        float haze = -u_dehazeAmt * 0.35;
        lin += (0.85 - lin) * haze;
      }
    }
    lin *= u_expGain;
    if (u_shoulderKnee < 1.0) {
      float y = dot(lin, LUMA);
      if (y > u_shoulderKnee) {
        lin *= (u_shoulderKnee + (1.0 - u_shoulderKnee) * (1.0 - exp(-(y - u_shoulderKnee) / (1.0 - u_shoulderKnee)))) / y;
      }
    }
    if (u_satGain != 1.0) {
      float gray = dot(lin, LUMA);
      lin = max(vec3(0.0), gray + (lin - gray) * u_satGain);
    }
    c = clamp(linearToSrgb(lin), 0.0, 1.0);
    if (u_contrastS != 0.0) {
      c = clamp(c - u_contrastS * sin(6.283185307 * c), 0.0, 1.0);
    }
    if (u_hiAmt != 0.0 || u_shAmt != 0.0) {
      float lum = dot(c, LUMA);
      float hMask = smoothstepClamp(0.32, 1.0, lum);
      float sMask = 1.0 - smoothstepClamp(0.0, 0.55, lum);
      float d = u_hiAmt * hMask + u_shAmt * sMask;
      c += d >= 0.0 ? d * (1.0 - c) : d * c;
    }
    if (u_useGuide > 0.5 && u_clarityAmt != 0.0) {
      float lumC = clamp(dot(c, LUMA), 0.0, 1.0);
      float mid = 1.0 - (2.0 * lumC - 1.0) * (2.0 * lumC - 1.0);
      float gdMid = texture2D(u_guide, v_uv).g;
      c += u_clarityAmt * (lumC - gdMid) * (0.3 + 0.7 * mid);
    }
    if (u_whitesAmt != 0.0 || u_blacksAmt != 0.0) {
      float lum = dot(c, LUMA);
      c += u_whitesAmt * smoothstepClamp(0.45, 1.0, lum) + u_blacksAmt * (1.0 - smoothstepClamp(0.0, 0.55, lum));
    }
    c = clamp(mix(src, clamp(c, 0.0, 1.0), m), 0.0, 1.0);
  }

  if (u_overlayAlpha > 0.0 && m > 0.002) {
    c = mix(c, vec3(0.92, 0.22, 0.22), clamp(m * u_overlayAlpha, 0.0, 0.72));
  }

  if (u_showClip > 0.5) {
    if (max(c.r, max(c.g, c.b)) >= 0.996) { gl_FragColor = vec4(1.0, 0.18, 0.12, 1.0); return; }
    if (min(c.r, min(c.g, c.b)) <= 0.004) { gl_FragColor = vec4(0.12, 0.45, 1.0, 1.0); return; }
  }
  gl_FragColor = vec4(c, 1.0);
}`;

const BLIT_FRAG = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv);
}`;

const MASK_GUIDE_MAX_DIM = 512;
const MASK_GUIDE_THROTTLE_MS = 45;
const MASK_CACHE_MAX = 24;
const maskAlphaCache = new Map();
function getCachedMaskRGBA(mask, iw, ih, maxDim = 512) {
  const { mw, mh } = maskTexSize(iw, ih, maxDim);
  const key = `${mw}x${mh}|${maskGeomKey(mask, iw, ih)}`;
  let hit = maskAlphaCache.get(key);
  if (hit) {
    maskAlphaCache.delete(key);
    maskAlphaCache.set(key, hit);
    return hit;
  }
  const rgba = packMaskRGBA(rasterizeMaskAlpha(mask, mw, mh, iw, ih));
  hit = { mw, mh, rgba };
  maskAlphaCache.set(key, hit);
  if (maskAlphaCache.size > MASK_CACHE_MAX) {
    maskAlphaCache.delete(maskAlphaCache.keys().next().value);
  }
  return hit;
}

/* compileAdjust()'s white balance as the shader's mat3 (GLSL matrices are
   column-major): pv 2's matrix transposed, or pv 1's gains on the diagonal. */
function wbMatColumnMajor(c) {
  const m = c.wbMat;
  if (m) return new Float32Array([m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]);
  return new Float32Array([c.wbGainR, 0, 0, 0, c.wbGainG, 0, 0, 0, c.wbGainB]);
}

function compileGLShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const msg = `GLImage shader compile error: ${gl.getShaderInfoLog(sh)}`;
    console.error(msg);
    if (typeof window !== "undefined" && window.meridian?.logError) window.meridian.logError(msg);
  }
  return sh;
}

/* Converts stamp strokes (original-image absolute px) into the pixel space
   of WHATEVER texture is currently uploaded, given texRegion = {sx, sy, sw}:
   the original-image-px sub-rectangle that texture depicts (sx=sy=0, sw=iw
   for the full proxy; tile.sx/sy/sw for a deep-zoom tile). This is what lets
   the same stamp state render correctly on both the base proxy image and a
   higher-res tile without Editor needing to know which texture size a given
   GLImage instance actually uploaded. */
function mapStampToTexSpace(stamp, texRegion, texW) {
  if (!stamp || !stamp.length || !texRegion || !texRegion.sw || !texW) return [];
  const s0 = texW / texRegion.sw;
  return stamp.map((s) => ({
    radius: s.radius * s0,
    dx: s.dx * s0,
    dy: s.dy * s0,
    feather: s.feather,
    opacity: s.opacity,
    mode: s.mode,
    ...(s.aiMode ? { aiMode: s.aiMode } : null),
    ...(s.variant > 0 ? { variant: Math.floor(s.variant) } : null),
    points: s.points.map((p) => ({
      x: (p.x - texRegion.sx) * s0, y: (p.y - texRegion.sy) * s0,
      // per-dab offset override (see stampTool.mjs header) — a relative
      // vector, so only scale applies, same as the stroke-level dx/dy above
      ...(p.dx !== undefined ? { dx: p.dx * s0, dy: p.dy * s0 } : null),
    })),
  }));
}

/* Same as mapStampToTexSpace, for red-eye entries: the uploaded texture is
   the UNROTATED original (CSS rotates it), so only translate + scale. */
function mapRedEyeToTexSpace(redeye, texRegion, texW) {
  if (isEmptyRedEye(redeye) || !texRegion || !texRegion.sw || !texW) return [];
  const s0 = texW / texRegion.sw;
  return mapRedEye(redeye, (x, y) => [(x - texRegion.sx) * s0, (y - texRegion.sy) * s0], 0, s0);
}

/* How long the composited texture has to sit unchanged before GLImage
   recomputes its guide planes (colorAdjust.mjs computeGuides — hundreds
   of ms at proxy size). Painting a stamp stroke re-uploads every frame;
   recomputing on each of those would stall the brush, so the guides lag
   slightly behind retouching instead (still correct for the image as a
   whole, just not yet aware of the newest stroke for a moment). */
const GUIDE_RECOMPUTE_DELAY = 350;
// Session LRU cache for guide planes (Highlights/Shadows/Texture/Clarity/Dehaze)
// so reopening or flipping between edited photos renders instantaneously with
// zero "original flash → edit applied 400ms later" jump.
const GUIDES_CACHE_MAX = 16;
const guidesCache = new Map();
function guidesCachePut(key, val) {
  guidesCache.delete(key);
  guidesCache.set(key, val);
  if (guidesCache.size > GUIDES_CACHE_MAX) guidesCache.delete(guidesCache.keys().next().value);
}

/* Remove mode's fills, both off the UI thread. PatchMatch: a GLImage
   composite queues it (removeTool's setAsyncFill) and it runs in a Web
   Worker (src/fillWorker.js). The networks (MI-GAN / LaMa): queued once
   PatchMatch's crop exists, sent over IPC to main.cjs, which runs them in
   their own utility process. Both go through main's disk cache first
   (fill-cache-*), so a photo reopened later doesn't recompute its strokes.
   As results land, EVERY GLImage recomposites (a job queued by the base
   image may be taken by the deep-zoom tile's drain, or vice versa — the
   module queues are shared). */
const fillRedraws = new Set();
// number of on-screen GLImage instances currently waiting on a Remove fill
// (drives the "Filling…" pill via useFillsBusy). Keyed per mounted GLImage
// so background filmstrip bakes, orphan composites, or superseded jobs from a
// previous mode never keep "Filling…" stuck once the visible photo is ready.
const activePendingViews = new Set();
const fillBusy = { n: 0, subs: new Set() };
let redrawQueued = false;
function updateFillBusy() {
  const n = activePendingViews.size;
  if (n === fillBusy.n) return;
  fillBusy.n = n;
  for (const notify of fillBusy.subs) notify();
}
function useFillsBusy() {
  return useSyncExternalStore((notify) => { fillBusy.subs.add(notify); return () => fillBusy.subs.delete(notify); }, () => fillBusy.n);
}
// coalesced: fills landing close together cost one recomposite, not one each
function redrawFills() {
  if (redrawQueued) return;
  redrawQueued = true;
  setTimeout(() => {
    redrawQueued = false;
    for (const redraw of fillRedraws) redraw();
    updateFillBusy();
  }, 40);
}

let fillWorker;
const inflightFillKeys = new Set();
function getFillWorker() {
  if (fillWorker === undefined) {
    try {
      fillWorker = new Worker(new URL("../fillWorker.js", import.meta.url), { type: "module" });
      fillWorker.onmessage = ({ data }) => {
        if (data.straighten != null) { straightenCalls.get(data.straighten)?.(data.angle); straightenCalls.delete(data.straighten); return; }
        finishFill(data.key, data.pm, true);
      };
      fillWorker.onerror = () => {
        try { fillWorker?.terminate(); } catch {}
        fillWorker = null;
        for (const resolve of straightenCalls.values()) resolve(null);
        straightenCalls.clear();
        for (const k of inflightFillKeys) putFillResult(k, null);
        inflightFillKeys.clear();
        redrawFills();
      };
    } catch {
      fillWorker = null; // no worker: same fill, on this thread
    }
  }
  return fillWorker;
}
function finishFill(key, pm, fresh) {
  inflightFillKeys.delete(key);
  putFillResult(key, pm);
  if (fresh && pm && NATIVE) window.meridian.fillCachePut(`pm|${key}`, pm).catch(() => {});
  redrawFills();
}
function runFill(job) {
  inflightFillKeys.add(job.key);
  const worker = getFillWorker();
  if (worker) { worker.postMessage(job, [job.img.buffer]); return; }
  setTimeout(() => {
    let pm = null;
    try { inpaint(job.img, job.w, job.h, job.hole, job.seed); pm = Uint8Array.from(Uint8ClampedArray.from(job.img)); } catch {}
    finishFill(job.key, pm, true);
  }, 0);
}
function drainFillJobs() {
  for (const j of takeFillJobs()) {
    const expectedLen = j.w * j.h * 3;
    if (!NATIVE) { runFill(j); continue; }
    window.meridian.fillCacheGet(`pm|${j.key}`, expectedLen)
      .then((hit) => (hit && hit.byteLength === expectedLen ? finishFill(j.key, new Uint8Array(hit), false) : runFill(j)))
      .catch(() => runFill(j));
  }
  updateFillBusy();
}
setDrainFillJobs(drainFillJobs);
function drainNeuralJobs() {
  if (!NATIVE || !window.meridian?.neuralInpaint) return;
  for (const j of takeNeuralJobs()) {
    window.meridian.neuralInpaint({ key: j.key, w: j.w, h: j.h, rgb: j.rgb, hole: j.hole, engine: j.engine })
      .then((r) => putNeuralResult(j.key, r ? new Uint8Array(r) : null))
      .catch(() => putNeuralResult(j.key, null))
      .then(redrawFills);
  }
  updateFillBusy();
}

/* Auto Straighten (electron/autoStraighten.mjs, run in the same worker):
   the photo as the user sees it — its quarter turns applied, uncropped —
   at Lightroom's analysis size, 1024 px on the long edge. Resolves to the
   fine angle that levels it (degrees, Splicer's theta sign) or null. */
const straightenCalls = new Map();
let straightenSeq = 0;
async function autoStraightenPhoto(srcUrl, quarterTurns, focal35) {
  const img = await loadImage(srcUrl);
  const s = Math.min(1, 1024 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * s)), h = Math.max(1, Math.round(img.naturalHeight * s));
  const q = ((quarterTurns % 4) + 4) % 4;
  const canvas = document.createElement("canvas");
  canvas.width = q % 2 ? h : w;
  canvas.height = q % 2 ? w : h;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(q * Math.PI / 2);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const worker = getFillWorker();
  if (!worker) return autoStraightenAngle(data, width, height, 4, focal35);
  return new Promise((resolve) => {
    const id = ++straightenSeq;
    straightenCalls.set(id, resolve);
    worker.postMessage({ straighten: id, pixels: data, width, height, focal35 }, [data.buffer]);
  });
}

/* finished strokes of the on-screen composite go to the permanent stroke-patches
   store on disk (never evicted by LRU; independent of algorithm updates) */
let strokePersist = false;
if (NATIVE) {
  setStrokeCacheSink((key, entry) => {
    if (!strokePersist) return;
    const packed = packStrokeEntry(entry);
    if (window.meridian.strokePatchPut) window.meridian.strokePatchPut(key, packed).catch(() => {});
    else window.meridian.fillCachePut(`st|${key}`, packed).catch(() => {});
  });
}

/* Composites left unfinished: a photo switched away from (or the editor
   closed) while some of its Remove strokes were still filling. Their fills
   keep running and land on disk (pm|/nn|), but a stroke's FINAL output
   (st|, what restoreStrokeCache replays on the next open) is only stored by
   a composite that sees its result land — so an unfinished one is handed
   over here and recomposited off-screen as results land, until nothing is
   pending. Without this, reopening such a photo showed "Filling…" and
   rebuilt it stroke by stroke. */
const orphanComposites = new Map(); // src → { data, width, height, stamp }
const ORPHANS_MAX = 3;
function adoptOrphan(o) {
  orphanComposites.delete(o.src);
  orphanComposites.set(o.src, o);
  while (orphanComposites.size > ORPHANS_MAX) orphanComposites.delete(orphanComposites.keys().next().value);
  redrawFills();
}
function finishOrphans() {
  if (!orphanComposites.size) return;
  for (const [src, o] of orphanComposites) {
    setNeuralEnabled(NATIVE && !!window.meridian?.neuralInpaint);
    setAsyncFill(true);
    strokePersist = true;
    applyStampToRGBBuffer(new Uint8ClampedArray(o.data), o.width, o.height, 4, o.stamp);
    const pending = stampPending();
    strokePersist = false;
    setAsyncFill(false);
    setNeuralEnabled(false);
    if (!pending) orphanComposites.delete(src);
  }
  drainFillJobs();
  drainNeuralJobs();
  // nothing left running means nothing more will land (e.g. a network run
  // that failed): what's stored is all there will be
  if (!fillsInProgress()) orphanComposites.clear();
}
fillRedraws.add(finishOrphans);



/* AI for Remove: opt-in modes (main.cjs's "AI for Remove" section) */
const AI_MODES = [
  { key: "off", label: "Basic", tip: "Basic — classic content-aware fill, no AI" },
  { key: "fast", label: "Fast", tip: "MI-GAN + full-res texture synthesis — fast & sharp, included" },
  { key: "max", label: "Max", tip: "LaMa + full-res texture synthesis — best structure for big objects" },
];

function getPristineData(p) {
  if (p.data) return p.data;
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  const ctx = c.getContext("2d");
  ctx.drawImage(p.img, 0, 0);
  p.data = ctx.getImageData(0, 0, p.width, p.height).data;
  return p.data;
}

const GLImage = memo(function GLImage({ className, style, src, draggable, adjust, stamp, redeye, masks = null, maskOverlayId = null, origSize = null, texRegion, origDiag, showClipping = false, vigCrop = null, texRect = null, smoothLoad = false, captureRef = null }) {
  const coldLoadStartRef = useRef(0);
  const lastUploadRef = useRef(null);
  const canvasRef = useRef(null);
  const glRef = useRef(null);
  const texRef = useRef(null);
  const curveTexRef = useRef(null);
  const maskTexRef = useRef(null);
  const fboRef = useRef(null); // { w, h, fbo: [f0, f1], tex: [t0, t1] }
  const lastCurveRef = useRef(null);
  const compiledRef = useRef({ adjust: null, c: null });
  const rafRef = useRef(0);
  const adjustRef = useRef(adjust);
  adjustRef.current = adjust;
  const masksRef = useRef(masks);
  masksRef.current = masks;
  const maskOverlayIdRef = useRef(maskOverlayId);
  maskOverlayIdRef.current = maskOverlayId;
  const origSizeRef = useRef(origSize);
  origSizeRef.current = origSize;
  const showClipRef = useRef(showClipping);
  showClipRef.current = showClipping;
  const vigCropRef = useRef(vigCrop);
  vigCropRef.current = vigCrop;
  const texRectRef = useRef(texRect);
  texRectRef.current = texRect;
  const stampRef = useRef(stamp);
  stampRef.current = stamp;
  const redeyeRef = useRef(redeye);
  redeyeRef.current = redeye;
  const origDiagRef = useRef(origDiag);
  origDiagRef.current = origDiag;
  // guide planes for the CURRENT composite: { version, airlight } once
  // uploaded to guideTexRef; `compositeRef` is what they get computed from
  const guideTexRef = useRef(null);
  const guideRef = useRef(null);
  const maskGuideTexRef = useRef(null);
  const maskGuideFboRef = useRef(null);
  const maskGuideRef = useRef(null);
  const maskGuideTimerRef = useRef(0);
  const maskGuideLastAtRef = useRef(0);
  const maskGuideForceRef = useRef(false);
  const compositeRef = useRef(null); // { version, data, width, height, scale }
  const guideTimerRef = useRef(0);
  const texRegionRef = useRef(texRegion);
  texRegionRef.current = texRegion;
  const srcRef = useRef(src);
  srcRef.current = src;
  const pristineRef = useRef(null); // { src, width, height, data, img } — decoded once per unique `src`
  const uploadTokenRef = useRef(0);
  const uploadRafRef = useRef(0);
  const restoredRef = useRef(null); // { src, done }: the image whose strokes are restored from disk (restoreStrokeCache)
  const unfinishedRef = useRef(null); // the last composite, while some stroke in it is still filling (see adoptOrphan)
  const viewTokenRef = useRef(Symbol("glview"));

  const uploadGuideTexture = useCallback((g, comp, guides) => {
    const { gl } = g;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, guideTexRef.current);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, guides.width, guides.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, guides.data);
    gl.activeTexture(gl.TEXTURE0);
    guideRef.current = { src: comp.src, version: comp.version, airlight: guides.airlight };
  }, []);

  /* Guide planes for the latest composite (see GUIDE_RECOMPUTE_DELAY).
     Only ever runs when a guide-reading slider is actually in use — draw()
     is what asks for it — so photos edited with per-pixel sliders only
     never pay for it. */
  const scheduleGuides = useCallback((delay) => {
    clearTimeout(guideTimerRef.current);
    guideTimerRef.current = setTimeout(() => {
      const comp = compositeRef.current;
      const g = glRef.current;
      if (!comp || !g) return;
      let guides = guidesCache.get(comp.guideKey);
      if (!guides) {
        const data = comp.getData();
        guides = computeGuides(data, comp.width, comp.height, 4, { scale: comp.scale, origDiag: origDiagRef.current, maxDim: 1024 });
        guidesCachePut(comp.guideKey, guides);
      }
      uploadGuideTexture(g, comp, guides);
      // via ref: scheduleDraw is defined below (and itself depends on draw,
      // which depends on this)
      if (redrawRef.current) redrawRef.current();
    }, delay);
  }, [uploadGuideTexture]);
  const redrawRef = useRef(null);

  const draw = useCallback((syncMaskGuides = false) => {
    const g = glRef.current;
    const canvas = canvasRef.current;
    const comp = compositeRef.current;
    if (!g || !texRef.current || !canvas || !comp || comp.src !== srcRef.current) return;
    const { gl } = g;
    if (compiledRef.current.adjust !== adjustRef.current) {
      compiledRef.current = { adjust: adjustRef.current, c: compileAdjust(adjustRef.current) };
    }
    const c = compiledRef.current.c;
    // guides: usable if they belong to this image (possibly one composite
    // behind — see GUIDE_RECOMPUTE_DELAY); (re)computed on demand
    const curMasks = Array.isArray(masksRef.current) ? masksRef.current : [];
    const ovId = maskOverlayIdRef.current;
    const renderPasses = [];
    for (const m of curMasks) {
      if (!m) continue;
      const isOv = !!(ovId && m.id === ovId);
      const hasAdj = m.enabled !== false && !isDefaultMaskAdjust(m.adjust);
      if (hasAdj || isOv) renderPasses.push({ mask: m, hasAdj, isOv });
    }
    const useMaskPipeline = renderPasses.length > 0 && !!g.maskProg && !!maskTexRef.current;
    const maskWantsGuides = renderPasses.some((rp) => rp.hasAdj && maskNeedsGuides(compileMaskAdjust(rp.mask.adjust)));
    const isGlobalDefault = isDefaultAdjust(adjustRef.current);
    const needPostMaskGuide = useMaskPipeline && maskWantsGuides && !isGlobalDefault && !!g.blitProg && !!maskGuideTexRef.current;
    if (!needPostMaskGuide) {
      clearTimeout(maskGuideTimerRef.current);
      maskGuideTimerRef.current = 0;
      maskGuideForceRef.current = false;
    }

    let gr = guideRef.current;
    const wantGuides = needsGuides(c) || (maskWantsGuides && !needPostMaskGuide);
    let useGuide = wantGuides && gr && comp && gr.src === comp.src;
    if (wantGuides && comp && !useGuide) {
      // First frame for this photo with guide-dependent edits (Shadows/Highlights/
      // Clarity/Dehaze): never flash an unedited frame first — grab from LRU
      // cache (0 ms) or compute once synchronously before drawing the first frame.
      let guides = guidesCache.get(comp.guideKey);
      if (!guides) {
        const data = comp.getData();
        guides = computeGuides(data, comp.width, comp.height, 4, { scale: comp.scale, origDiag: origDiagRef.current, maxDim: 1024 });
        guidesCachePut(comp.guideKey, guides);
      }
      uploadGuideTexture(g, comp, guides);
      gr = guideRef.current;
      useGuide = true;
    } else if (wantGuides && comp && gr.version !== comp.version) {
      const cached = guidesCache.get(comp.guideKey);
      if (cached) {
        uploadGuideTexture(g, comp, cached);
        gr = guideRef.current;
      } else {
        scheduleGuides(GUIDE_RECOMPUTE_DELAY);
      }
    }

    // Lazily allocate ping-pong FBO pair only when masks are actually used
    const bw = gl.drawingBufferWidth, bh = gl.drawingBufferHeight;
    let fboState = fboRef.current;
    if (useMaskPipeline && (!fboState || fboState.w !== bw || fboState.h !== bh)) {
      if (fboState) {
        gl.deleteFramebuffer(fboState.fbo[0]); gl.deleteFramebuffer(fboState.fbo[1]);
        gl.deleteTexture(fboState.tex[0]); gl.deleteTexture(fboState.tex[1]);
      }
      const mk = () => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        const f = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, f);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
        return { t, f };
      };
      const a = mk(), b = mk();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texRef.current);
      fboState = fboRef.current = { w: bw, h: bh, fbo: [a.f, b.f], tex: [a.t, b.t] };
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, useMaskPipeline ? fboState.fbo[0] : null);
    gl.viewport(0, 0, bw, bh);
    gl.useProgram(g.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, g.quadBuf);
    gl.enableVertexAttribArray(g.posLoc);
    gl.vertexAttribPointer(g.posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, guideTexRef.current);
    gl.uniform1i(g.uGuide, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texRef.current);
    gl.uniform1i(g.uTex, 0);
    gl.uniform1f(g.uUseGuide, useGuide ? 1 : 0);
    gl.uniformMatrix3fv(g.uWbMat, false, wbMatColumnMajor(c));
    gl.uniform1f(g.uSat, c.satGain);
    gl.uniform1f(g.uExp, c.exposureGain);
    gl.uniform1f(g.uContrast, c.contrastAmt);
    gl.uniform1f(g.uHi, c.highlightGain);
    gl.uniform1f(g.uSh, c.shadowGain);
    gl.uniform1f(g.uWhite, c.whiteShift);
    gl.uniform1f(g.uBlack, c.blackShift);
    gl.uniform1f(g.uPv, c.pv);
    gl.uniform1f(g.uVibrance, c.vibrance);
    gl.uniform1f(g.uTextureAmt, c.textureAmt);
    gl.uniform1f(g.uClarityAmt, c.clarityAmt);
    gl.uniform1f(g.uDehazeAmt, c.dehazeAmt);
    gl.uniform1f(g.uAirlight, useGuide ? gr.airlight : 1);
    gl.uniform1f(g.uShoulderKnee, c.shoulderKnee);
    gl.uniform1f(g.uHiStops, c.hiStops);
    gl.uniform1f(g.uShStops, c.shStops);
    gl.uniform1f(g.uContrastS, c.contrastS);
    gl.uniform1f(g.uWhitesAmt, c.whitesAmt);
    gl.uniform1f(g.uBlacksAmt, c.blacksAmt);
    if (c.useCurve && c.curveLut && curveTexRef.current) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, curveTexRef.current);
      const curCurve = adjustRef.current?.curve;
      if (lastCurveRef.current !== curCurve) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, c.curveLut);
        lastCurveRef.current = curCurve;
      }
      gl.uniform1i(g.uCurve, 2);
      gl.activeTexture(gl.TEXTURE0);
    } else if (curveTexRef.current) {
      lastCurveRef.current = null;
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, curveTexRef.current);
      gl.uniform1i(g.uCurve, 2);
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.uniform1f(g.uUseCurve, c.useCurve ? 1 : 0);
    gl.uniform1f(g.uUseHsl, c.useHsl ? 1 : 0);
    if (c.useHsl) {
      gl.uniform1fv(g.uHslH, c.hslH);
      gl.uniform1fv(g.uHslS, c.hslS);
      gl.uniform1fv(g.uHslL, c.hslL);
    }
    gl.uniform1f(g.uSharpenAmt, c.sharpenAmt);
    gl.uniform1f(g.uSharpenMask, c.sharpenMask);
    gl.uniform1f(g.uVigAmt, c.vignetteAmt);
    gl.uniform1f(g.uVigFeather, c.vignetteFeather);
    const vc = vigCropRef.current;
    if (vc) {
      gl.uniform4f(g.uVigBox, vc.cx, vc.cy, vc.hx, vc.hy);
      gl.uniform2f(g.uVigRot, vc.cs, vc.sn);
      gl.uniform2f(g.uVigAspect, vc.ax, vc.ay);
    } else {
      gl.uniform4f(g.uVigBox, 0.5, 0.5, 0.5, 0.5);
      gl.uniform2f(g.uVigRot, 1, 0);
      gl.uniform2f(g.uVigAspect, 1, 1);
    }
    const tr = texRectRef.current;
    if (tr) gl.uniform4f(g.uTexRect, tr[0], tr[1], tr[2], tr[3]);
    else gl.uniform4f(g.uTexRect, 0, 0, 1, 1);
    gl.uniform1f(g.uShowClip, !useMaskPipeline && showClipRef.current ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (useMaskPipeline) {
      let maskGuideTex = guideTexRef.current;
      let maskUseGuide = useGuide;
      if (needPostMaskGuide) {
        const vigKey = c.vignetteAmt !== 0 ? vigCropRef.current : null;
        const preGuideVer = useGuide ? (gr?.version || 0) : 0;
        const mg = maskGuideRef.current;
        const mgMatches = !!(
          mg &&
          mg.src === comp.src &&
          mg.compVersion === comp.version &&
          mg.guideVersion === preGuideVer &&
          mg.adjust === adjustRef.current &&
          mg.vigCrop === vigKey &&
          mg.texRect === texRectRef.current
        );
        const sameSrc = !!(mg && mg.src === comp.src);
        const now = performance.now();
        const shouldComputeNow = !mgMatches && (
          syncMaskGuides ||
          !sameSrc ||
          maskGuideForceRef.current ||
          now - maskGuideLastAtRef.current >= MASK_GUIDE_THROTTLE_MS
        );
        if (shouldComputeNow) {
          clearTimeout(maskGuideTimerRef.current);
          maskGuideTimerRef.current = 0;
          maskGuideForceRef.current = false;
          const ds = Math.min(1, MASK_GUIDE_MAX_DIM / Math.max(1, bw, bh));
          const dw = Math.max(1, Math.round(bw * ds));
          const dh = Math.max(1, Math.round(bh * ds));
          let mgFbo = maskGuideFboRef.current;
          if (!mgFbo || mgFbo.w !== dw || mgFbo.h !== dh) {
            if (mgFbo) {
              gl.deleteFramebuffer(mgFbo.fbo);
              gl.deleteTexture(mgFbo.tex);
            }
            const t = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, dw, dh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            const f = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, f);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
            mgFbo = maskGuideFboRef.current = { w: dw, h: dh, fbo: f, tex: t, buf: new Uint8Array(dw * dh * 4) };
          }
          // Downsample post-global-adjust fboState.tex[0] into mgFbo and read back
          gl.bindFramebuffer(gl.FRAMEBUFFER, mgFbo.fbo);
          gl.viewport(0, 0, dw, dh);
          gl.useProgram(g.blitProg.prog);
          gl.bindBuffer(gl.ARRAY_BUFFER, g.quadBuf);
          gl.enableVertexAttribArray(g.blitProg.posLoc);
          gl.vertexAttribPointer(g.blitProg.posLoc, 2, gl.FLOAT, false, 0, 0);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, fboState.tex[0]);
          gl.uniform1i(g.blitProg.uTex, 0);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          gl.readPixels(0, 0, dw, dh, gl.RGBA, gl.UNSIGNED_BYTE, mgFbo.buf);

          const postGuides = computeGuides(mgFbo.buf, dw, dh, 4, {
            scale: comp.scale * (dw / Math.max(1, bw)),
            origDiag: origDiagRef.current,
            maxDim: MASK_GUIDE_MAX_DIM,
            maskOnly: true,
          });
          // gl.readPixels returns row 0 = bottom (v_uv.y = 0). Upload with FLIP_Y=false
          // so row 0 stays at v_uv.y = 0, then immediately restore FLIP_Y=true.
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, maskGuideTexRef.current);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, postGuides.width, postGuides.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, postGuides.data);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          gl.activeTexture(gl.TEXTURE0);

          maskGuideRef.current = {
            src: comp.src,
            compVersion: comp.version,
            guideVersion: preGuideVer,
            adjust: adjustRef.current,
            vigCrop: vigKey,
            texRect: texRectRef.current,
          };
          maskGuideLastAtRef.current = performance.now();
        } else if (!mgMatches && !maskGuideTimerRef.current) {
          maskGuideTimerRef.current = setTimeout(() => {
            maskGuideTimerRef.current = 0;
            maskGuideForceRef.current = true;
            if (redrawRef.current) redrawRef.current();
          }, MASK_GUIDE_THROTTLE_MS);
        }
        maskGuideTex = maskGuideTexRef.current;
        maskUseGuide = true;
      }

      const os = origSizeRef.current;
      const miw = os?.w || comp.width;
      const mih = os?.h || comp.height;
      const mp = g.maskProg;
      gl.useProgram(mp.prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.quadBuf);
      gl.enableVertexAttribArray(mp.posLoc);
      gl.vertexAttribPointer(mp.posLoc, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, maskGuideTex);
      gl.uniform1i(mp.uGuide, 1);
      gl.uniform1f(mp.uUseGuide, maskUseGuide ? 1 : 0);
      if (tr) gl.uniform4f(mp.uTexRect, tr[0], tr[1], tr[2], tr[3]);
      else gl.uniform4f(mp.uTexRect, 0, 0, 1, 1);

      let readIdx = 0;
      for (let i = 0; i < renderPasses.length; i++) {
        const rp = renderPasses[i];
        const isLast = i === renderPasses.length - 1;
        const { mw, mh, rgba } = getCachedMaskRGBA(rp.mask, miw, mih, 512);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, maskTexRef.current);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, mw, mh, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        gl.uniform1i(mp.uMask, 3);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, fboState.tex[readIdx]);
        gl.uniform1i(mp.uTex, 0);

        const mc = rp.hasAdj ? compileMaskAdjust(rp.mask.adjust) : compileMaskAdjust(null);
        gl.uniform1f(mp.uExpGain, mc.expGain);
        gl.uniform1f(mp.uShoulderKnee, mc.shoulderKnee);
        gl.uniform3f(mp.uWb, mc.wbR, mc.wbG, mc.wbB);
        gl.uniform1f(mp.uSatGain, mc.satGain);
        gl.uniform1f(mp.uContrastS, mc.contrastS);
        gl.uniform1f(mp.uHiAmt, mc.hiAmt);
        gl.uniform1f(mp.uShAmt, mc.shAmt);
        gl.uniform1f(mp.uWhitesAmt, mc.whitesAmt);
        gl.uniform1f(mp.uBlacksAmt, mc.blacksAmt);
        gl.uniform1f(mp.uClarityAmt, mc.clarityAmt);
        gl.uniform1f(mp.uDehazeAmt, mc.dehazeAmt);
        gl.uniform1f(mp.uOverlayAlpha, rp.isOv ? 0.42 : 0.0);
        gl.uniform1f(mp.uShowClip, isLast && showClipRef.current ? 1 : 0);

        gl.bindFramebuffer(gl.FRAMEBUFFER, isLast ? null : fboState.fbo[1 - readIdx]);
        gl.viewport(0, 0, bw, bh);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        readIdx = 1 - readIdx;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    if (smoothLoad) {
      if (coldLoadStartRef.current > 0) {
        const elapsed = performance.now() - coldLoadStartRef.current;
        coldLoadStartRef.current = 0;
        if (elapsed >= 28) {
          void canvas.offsetWidth;
          canvas.style.transition = "opacity 170ms cubic-bezier(.22, 1, .36, 1)";
          canvas.style.opacity = "1";
        } else {
          canvas.style.transition = "none";
          canvas.style.opacity = "1";
        }
      } else if (canvas.style.opacity === "0") {
        canvas.style.transition = "none";
        canvas.style.opacity = "1";
      }
    }
  }, [scheduleGuides, smoothLoad]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);
  redrawRef.current = scheduleDraw;

  /* Fast ~2ms GPU thumbnail capture straight from the already-rendered WebGL
     canvas — avoids running main-thread CPU PatchMatch/colorAdjust in bakePreview
     when saving previews or switching photos in the filmstrip. */
  const capturePreview = useCallback((targetSrc, origW, origH, edits, maxDim = 560) => {
    const g = glRef.current;
    const canvas = canvasRef.current;
    const comp = compositeRef.current;
    if (!g || !canvas || !comp || comp.src !== targetSrc || !canvas.width || !canvas.height) return null;
    if (unfinishedRef.current && unfinishedRef.current.src === targetSrc) return null;
    const upStamp = lastUploadRef.current?.stamp?.length ? lastUploadRef.current.stamp : null;
    const wantStamp = edits?.stamp?.length ? edits.stamp : null;
    const upEye = lastUploadRef.current?.redeye?.length ? lastUploadRef.current.redeye : null;
    const wantEye = edits?.redeye?.length ? edits.redeye : null;
    if (upStamp !== wantStamp || upEye !== wantEye) return null;
    const prevAdj = adjustRef.current;
    const prevClip = showClipRef.current;
    const prevMasks = masksRef.current;
    const prevOv = maskOverlayIdRef.current;
    const wantAdj = edits?.adjust || null;
    const wantMasks = edits?.masks || null;
    const needTempDraw = prevClip || prevOv != null || prevAdj !== wantAdj || prevMasks !== wantMasks;
    if (needTempDraw) {
      adjustRef.current = wantAdj;
      masksRef.current = wantMasks;
      maskOverlayIdRef.current = null;
      showClipRef.current = false;
    }
    draw(true);
    let dataUrl = null;
    try {
      const s0 = canvas.width / origW;
      const e = edits || { theta: 0, qcx: 0, qcy: 0, cw: origW, ch: origH };
      let outW = e.cw * s0, outH = e.ch * s0;
      const cap = maxDim / Math.max(outW, outH);
      if (cap < 1) { outW *= cap; outH *= cap; }
      outW = Math.max(1, Math.round(outW));
      outH = Math.max(1, Math.round(outH));
      const s = outW / e.cw;
      const out = document.createElement("canvas");
      out.width = outW; out.height = outH;
      const ctx = out.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, outW, outH);
      const srcW = canvas.width, srcH = canvas.height;
      const preScale = Math.min(1, (s * 1.25) / s0);
      const pre = downsampleSmooth(canvas, srcW, srcH, Math.max(1, Math.round(srcW * preScale)), Math.max(1, Math.round(srcH * preScale)));
      ctx.translate(outW / 2, outH / 2);
      ctx.scale(s / s0, s / s0);
      ctx.rotate(((e.theta || 0) * Math.PI) / 180);
      ctx.translate(-(e.qcx || 0) * s0, -(e.qcy || 0) * s0);
      ctx.drawImage(pre, 0, 0, pre.width, pre.height, -srcW / 2, -srcH / 2, srcW, srcH);
      if (pre !== canvas) { pre.width = 0; pre.height = 0; }
      dataUrl = out.toDataURL("image/jpeg", 0.82);
    } catch {}
    if (needTempDraw) {
      adjustRef.current = prevAdj;
      masksRef.current = prevMasks;
      maskOverlayIdRef.current = prevOv;
      showClipRef.current = prevClip;
      draw();
    }
    return dataUrl;
  }, [draw]);

  if (captureRef) {
    captureRef.current = {
      capturePreview,
      isPending: (targetSrc) => !!(unfinishedRef.current && (!targetSrc || unfinishedRef.current.src === targetSrc)),
    };
  }

  /* mount-once: WebGL context + program + fullscreen-quad + texture object
     (useLayoutEffect so glRef is live before the synchronous src upload below) */
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const gl = canvas.getContext("webgl", { premultipliedAlpha: false });
    if (!gl) return;
    const vs = compileGLShader(gl, gl.VERTEX_SHADER, GL_VERT);
    const fs = compileGLShader(gl, gl.FRAGMENT_SHADER, GL_FRAG);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const msg = `GLImage program link error: ${gl.getProgramInfoLog(prog)}`;
      console.error(msg);
      if (typeof window !== "undefined" && window.meridian?.logError) window.meridian.logError(msg);
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // NPOT textures (our proxy/tile images aren't power-of-two): CLAMP_TO_EDGE
    // + LINEAR with no mipmaps, or WebGL1 renders black.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    texRef.current = tex;

    // guide planes texture (unit 1) — starts as a 1×1 placeholder so the
    // sampler is never unbound; u_useGuide gates every read of it
    const guideTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, guideTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.activeTexture(gl.TEXTURE0);
    guideTexRef.current = guideTex;

    // 1D tone curve LUT texture (unit 2, 256×1 RGBA)
    const curveTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, curveTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.activeTexture(gl.TEXTURE0);
    curveTexRef.current = curveTex;

    // Mask alpha texture (unit 3)
    const maskTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    gl.activeTexture(gl.TEXTURE0);
    maskTexRef.current = maskTex;

    // Post-global-adjust guide planes texture for local masks (unit 1)
    const maskGuideTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, maskGuideTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.activeTexture(gl.TEXTURE0);
    maskGuideTexRef.current = maskGuideTex;

    // Passthrough shader for downsampling post-global-adjust FBO
    const bFs = compileGLShader(gl, gl.FRAGMENT_SHADER, BLIT_FRAG);
    const bProg = gl.createProgram();
    gl.attachShader(bProg, vs);
    gl.attachShader(bProg, bFs);
    gl.linkProgram(bProg);
    if (!gl.getProgramParameter(bProg, gl.LINK_STATUS)) {
      const msg = `GLImage blit program link error: ${gl.getProgramInfoLog(bProg)}`;
      console.error(msg);
      if (typeof window !== "undefined" && window.meridian?.logError) window.meridian.logError(msg);
    }
    const blitProg = {
      prog: bProg,
      posLoc: gl.getAttribLocation(bProg, "a_pos"),
      uTex: gl.getUniformLocation(bProg, "u_tex"),
    };

    // Compile Local Adjustment Mask shader program
    const mFs = compileGLShader(gl, gl.FRAGMENT_SHADER, MASK_FRAG);
    const mProg = gl.createProgram();
    gl.attachShader(mProg, vs);
    gl.attachShader(mProg, mFs);
    gl.linkProgram(mProg);
    if (!gl.getProgramParameter(mProg, gl.LINK_STATUS)) {
      const msg = `GLImage mask program link error: ${gl.getProgramInfoLog(mProg)}`;
      console.error(msg);
      if (typeof window !== "undefined" && window.meridian?.logError) window.meridian.logError(msg);
    }
    const maskProg = {
      prog: mProg,
      posLoc: gl.getAttribLocation(mProg, "a_pos"),
      uTex: gl.getUniformLocation(mProg, "u_tex"),
      uMask: gl.getUniformLocation(mProg, "u_mask"),
      uGuide: gl.getUniformLocation(mProg, "u_guide"),
      uUseGuide: gl.getUniformLocation(mProg, "u_useGuide"),
      uTexRect: gl.getUniformLocation(mProg, "u_texRect"),
      uExpGain: gl.getUniformLocation(mProg, "u_expGain"),
      uShoulderKnee: gl.getUniformLocation(mProg, "u_shoulderKnee"),
      uWb: gl.getUniformLocation(mProg, "u_wb"),
      uSatGain: gl.getUniformLocation(mProg, "u_satGain"),
      uContrastS: gl.getUniformLocation(mProg, "u_contrastS"),
      uHiAmt: gl.getUniformLocation(mProg, "u_hiAmt"),
      uShAmt: gl.getUniformLocation(mProg, "u_shAmt"),
      uWhitesAmt: gl.getUniformLocation(mProg, "u_whitesAmt"),
      uBlacksAmt: gl.getUniformLocation(mProg, "u_blacksAmt"),
      uClarityAmt: gl.getUniformLocation(mProg, "u_clarityAmt"),
      uDehazeAmt: gl.getUniformLocation(mProg, "u_dehazeAmt"),
      uOverlayAlpha: gl.getUniformLocation(mProg, "u_overlayAlpha"),
      uShowClip: gl.getUniformLocation(mProg, "u_showClip"),
    };

    glRef.current = {
      gl, prog, maskProg, blitProg, quadBuf: buf, posLoc,
      uTex: gl.getUniformLocation(prog, "u_tex"),
      uGuide: gl.getUniformLocation(prog, "u_guide"),
      uUseGuide: gl.getUniformLocation(prog, "u_useGuide"),
      uCurve: gl.getUniformLocation(prog, "u_curve"),
      uUseCurve: gl.getUniformLocation(prog, "u_useCurve"),
      uUseHsl: gl.getUniformLocation(prog, "u_useHsl"),
      uHslH: gl.getUniformLocation(prog, "u_hslH"),
      uHslS: gl.getUniformLocation(prog, "u_hslS"),
      uHslL: gl.getUniformLocation(prog, "u_hslL"),
      uSharpenAmt: gl.getUniformLocation(prog, "u_sharpenAmt"),
      uSharpenMask: gl.getUniformLocation(prog, "u_sharpenMask"),
      uVigAmt: gl.getUniformLocation(prog, "u_vigAmt"),
      uVigFeather: gl.getUniformLocation(prog, "u_vigFeather"),
      uVigBox: gl.getUniformLocation(prog, "u_vigBox"),
      uVigRot: gl.getUniformLocation(prog, "u_vigRot"),
      uVigAspect: gl.getUniformLocation(prog, "u_vigAspect"),
      uTexRect: gl.getUniformLocation(prog, "u_texRect"),
      uShowClip: gl.getUniformLocation(prog, "u_showClip"),
      uPv: gl.getUniformLocation(prog, "u_pv"),
      uVibrance: gl.getUniformLocation(prog, "u_vibrance"),
      uTextureAmt: gl.getUniformLocation(prog, "u_textureAmt"),
      uClarityAmt: gl.getUniformLocation(prog, "u_clarityAmt"),
      uDehazeAmt: gl.getUniformLocation(prog, "u_dehazeAmt"),
      uAirlight: gl.getUniformLocation(prog, "u_airlight"),
      uShoulderKnee: gl.getUniformLocation(prog, "u_shoulderKnee"),
      uHiStops: gl.getUniformLocation(prog, "u_hiStops"),
      uShStops: gl.getUniformLocation(prog, "u_shStops"),
      uContrastS: gl.getUniformLocation(prog, "u_contrastS"),
      uWhitesAmt: gl.getUniformLocation(prog, "u_whitesAmt"),
      uBlacksAmt: gl.getUniformLocation(prog, "u_blacksAmt"),
      uWbMat: gl.getUniformLocation(prog, "u_wbMat"),
      uSat: gl.getUniformLocation(prog, "u_satGain"),
      uExp: gl.getUniformLocation(prog, "u_exposureGain"),
      uContrast: gl.getUniformLocation(prog, "u_contrastAmt"),
      uHi: gl.getUniformLocation(prog, "u_highlightGain"),
      uSh: gl.getUniformLocation(prog, "u_shadowGain"),
      uWhite: gl.getUniformLocation(prog, "u_whiteShift"),
      uBlack: gl.getUniformLocation(prog, "u_blackShift"),
    };

    return () => {
      const lose = gl.getExtension("WEBGL_lose_context");
      if (lose) lose.loseContext();
      glRef.current = null;
      texRef.current = null;
      guideTexRef.current = null;
      maskGuideTexRef.current = null;
      maskGuideFboRef.current = null;
      maskGuideRef.current = null;
      maskGuideForceRef.current = false;
      curveTexRef.current = null;
      maskTexRef.current = null;
      fboRef.current = null;
      clearTimeout(guideTimerRef.current);
      clearTimeout(maskGuideTimerRef.current);
      maskGuideTimerRef.current = 0;
    };
  }, []);

  /* Recomposite (if there are any stamp strokes) + upload the texture,
     reading the LATEST stamp/draft/texRegion from refs rather than whatever
     was current when this got scheduled (see scheduleUpload). Stamps are
     composited on the CPU — via the exact same electron/stampTool.mjs
     function the export bake paths use — against a pristine pixel buffer
     decoded once per `src`. This is deliberately NOT a shader-side per-dab
     loop sampling a single static texture: that would make every stroke's
     source always read the UNEDITED original, so a second stroke sourcing
     from an area an earlier stroke had already cloned over would show the
     old, pre-edit content instead of what's actually on screen.

     `draft` (Editor's in-progress stroke, while a drag is still down — see
     StampOverlay) gets folded into the SAME composite call, not rendered
     any other way. It used to drive only an SVG outline while the drag was
     live, showing literally the untouched original underneath — which
     read as "looks great while editing" for no reason other than nothing
     had actually been cloned yet, then looked different the instant the
     real algorithm ran for the first time at commit. Running the identical
     function on the identical merged stroke list here means there is no
     longer a second, different code path to diverge from: what's on
     screen during the drag IS what gets committed, pixel for pixel. */
  const uploadTexture = useCallback(() => {
    const p = pristineRef.current;
    const g = glRef.current;
    const canvas = canvasRef.current;
    // p.src !== srcRef.current: `src` and `texRegion` typically change
    // together (a deep-zoom tile swapping in brings both a new crop window
    // AND a new image URL at once), but the new pristine buffer only exists
    // once its own decode effect finishes — an async step. Without this
    // check, a texRegion-change here would fire first, this recomposite
    // would run using the OLD pristine buffer's pixel data, and resize the
    // canvas to the OLD image's dimensions — while the CSS box driving this
    // canvas's on-screen position/size has already jumped to the NEW tile's
    // (different) bounds, since that's driven directly by React state, not
    // by this decode. The result is one visible frame of the previous
    // tile's content stretched/repositioned into the new tile's box (looks
    // like the same photo "blinking" with a shift) before the real decode
    // lands and the src-decode effect below calls scheduleUpload() again
    // with the correct buffer.
    if (!p || !g || !canvas || p.src !== srcRef.current) return;
    canvas.width = p.width;
    canvas.height = p.height;
    g.gl.bindTexture(g.gl.TEXTURE_2D, texRef.current);
    // only committed strokes: one being drawn shows as its outline only
    // (StampOverlay) and takes effect when the drag ends — recompositing a
    // full-size photo on every pointermove made drawing stutter (the user's
    // call: see the outline while painting, the result on release)
    const texStamp = mapStampToTexSpace(stampRef.current, texRegionRef.current, p.width);
    const texRedEye = mapRedEyeToTexSpace(redeyeRef.current, texRegionRef.current, p.width);
    // same order as every bake path: stamp/heal → red eye → (color, in the shader)
    // first composite of a newly decoded image (or if evicted from RAM LRU):
    // bring its finished strokes back from permanent disk storage first (~3 ms),
    // so opening an already-edited photo NEVER recomputes its fills.
    if (texStamp.length && NATIVE) {
      const allWarm = areStrokesCached(p.width, p.height, texStamp);
      const restoreSig = `${p.src}|${texStamp.map((s) => `${s.mode || "c"}:${s.aiMode || ""}:${s.variant || 0}`).join(",")}`;
      if (!allWarm && restoredRef.current?.sig !== restoreSig) {
        const r = restoredRef.current = { sig: restoreSig, done: false };
        restoreStrokeCache(p.width, p.height, texStamp, (key) => {
          if (window.meridian.strokePatchGet) {
            return window.meridian.strokePatchGet(key).catch(() => null);
          }
          return window.meridian.fillCacheGet(`st|${key}`, 0).catch(() => null);
        })
          .catch(() => {})
          .then(() => { r.done = true; scheduleUpload(); });
        return;
      }
      if (restoredRef.current?.sig === restoreSig && !restoredRef.current.done) return;
    }
    let pixels = null;
    if (texStamp.length || texRedEye.length) {
      const pristine = getPristineData(p);
      pixels = new Uint8ClampedArray(pristine);
      if (texStamp.length) {
        // background fills and neural jobs only for THIS on-screen composite
        // (not for the histogram's or thumbnails' own small bakes) — see
        // drainFillJobs / drainNeuralJobs
        setNeuralEnabled(NATIVE && !!window.meridian?.neuralInpaint);
        setAsyncFill(true);
        strokePersist = true;
        applyStampToRGBBuffer(pixels, p.width, p.height, 4, texStamp);
        const pending = stampPending();
        unfinishedRef.current = pending ? { src: p.src, data: pristine, width: p.width, height: p.height, stamp: texStamp } : null;
        if (pending) activePendingViews.add(viewTokenRef.current);
        else activePendingViews.delete(viewTokenRef.current);
        strokePersist = false;
        setAsyncFill(false);
        setNeuralEnabled(false);
        drainFillJobs();
        drainNeuralJobs();
        updateFillBusy();
      } else {
        unfinishedRef.current = null;
        activePendingViews.delete(viewTokenRef.current);
        updateFillBusy();
      }
      if (texRedEye.length) applyRedEyeToRGBBuffer(pixels, p.width, p.height, 4, texRedEye);
      g.gl.texImage2D(g.gl.TEXTURE_2D, 0, g.gl.RGBA, p.width, p.height, 0, g.gl.RGBA, g.gl.UNSIGNED_BYTE, pixels);
    } else {
      unfinishedRef.current = null;
      activePendingViews.delete(viewTokenRef.current);
      updateFillBusy();
      g.gl.texImage2D(g.gl.TEXTURE_2D, 0, g.gl.RGBA, g.gl.RGBA, g.gl.UNSIGNED_BYTE, p.img);
    }
    // what the guide planes get computed from (see scheduleGuides); version
    // bumps on every upload so draw() knows the current guides are stale
    const tr = texRegionRef.current;
    const stampSig = texStamp.length
      ? `${texStamp.map((s) => `${s.mode || "c"}:${s.aiMode || ""}:${s.variant || 0}:${Math.round(s.radius)}:${Math.round(s.dx)},${Math.round(s.dy)}:${s.points.length}:${Math.round(s.points[0]?.x || 0)},${Math.round(s.points[0]?.y || 0)}`).join(";")}:${unfinishedRef.current ? "p" : "d"}`
      : "0";
    const eyeSig = texRedEye.length
      ? texRedEye.map((e) => `${Math.round(e.x)},${Math.round(e.y)}:${Math.round((e.size || 1) * 100)}:${Math.round((e.darken || 0) * 100)}`).join(";")
      : "0";
    compositeRef.current = {
      src: p.src,
      version: (compositeRef.current ? compositeRef.current.version : 0) + 1,
      guideKey: `${p.src}|${p.width}x${p.height}|${stampSig}|${eyeSig}`,
      data: pixels,
      getData: () => pixels || getPristineData(p),
      width: p.width, height: p.height,
      scale: tr && tr.sw ? p.width / tr.sw : 1,
    };
    lastUploadRef.current = { src: p.src, stamp: stampRef.current, redeye: redeyeRef.current, texRegion: texRegionRef.current };
    if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; }
    draw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draw]);

  /* Coalesced via requestAnimationFrame, same idea as scheduleDraw — a fast
     drag can emit a new dab well under 16ms apart, and recompositing (a
     typed-array clone + a handful of feathered-circle blends) plus a GPU
     upload is real CPU work, not a cheap uniform tweak; doing it once per
     dab rather than once per frame was measured to occasionally run long
     enough on a large brush to eat into the next pointermove's turn, which
     is a plausible cause of a drag feeling like it "drops" the gesture
     partway through. Only the latest stamp state as of the next frame is
     ever applied — nothing is lost, intermediate dabs just don't each get
     their own upload. */
  const scheduleUpload = useCallback(() => {
    if (uploadRafRef.current) return;
    uploadRafRef.current = requestAnimationFrame(() => {
      uploadRafRef.current = 0;
      uploadTexture();
    });
  }, [uploadTexture]);

  useEffect(() => {
    fillRedraws.add(scheduleUpload);
    return () => { fillRedraws.delete(scheduleUpload); };
  }, [scheduleUpload]);

  /* Swap `src` synchronously before paint when already decoded in imgReady
     (0ms instant cut, zero black frame); when cold-loading from disk, hide
     stale pixels immediately and fade the finished WebGL frame in smoothly. */
  useLayoutEffect(() => {
    let alive = true;
    if (!src) return undefined;
    const token = ++uploadTokenRef.current;
    clearTimeout(maskGuideTimerRef.current);
    maskGuideTimerRef.current = 0;
    maskGuideForceRef.current = false;
    if (uploadRafRef.current) {
      cancelAnimationFrame(uploadRafRef.current);
      uploadRafRef.current = 0;
    }
    const canvas = canvasRef.current;
    const cached = getCachedImage(src);
    let canSyncSwap = !!cached;
    if (canSyncSwap && stampRef.current?.length && NATIVE) {
      const texStamp = mapStampToTexSpace(stampRef.current, texRegionRef.current, cached.naturalWidth);
      if (texStamp.length && !areStrokesCached(cached.naturalWidth, cached.naturalHeight, texStamp)) {
        canSyncSwap = false;
      }
    }
    if (canSyncSwap) {
      coldLoadStartRef.current = 0;
      if (smoothLoad && canvas) {
        canvas.style.transition = "none";
        canvas.style.opacity = "1";
      }
      if (pristineRef.current?.src !== src) {
        pristineRef.current = { src, width: cached.naturalWidth, height: cached.naturalHeight, data: null, img: cached };
      }
      uploadTexture();
    } else {
      if (smoothLoad) {
        coldLoadStartRef.current = performance.now();
        if (canvas) {
          canvas.style.transition = "none";
          canvas.style.opacity = "0";
        }
      }
      if (pristineRef.current?.src === src) {
        uploadTexture();
      } else {
        loadImage(src).then((img) => {
          if (!alive || token !== uploadTokenRef.current) return;
          // Lazy 2D canvas readback: only materialize pixel bytes when stamps,
          // red-eye, or guide-based sliders actually need CPU access.
          pristineRef.current = { src, width: img.naturalWidth, height: img.naturalHeight, data: null, img };
          uploadTexture();
        }).catch(() => {});
      }
    }
    return () => {
      alive = false;
      // leaving this image (another photo, or the editor closing) with
      // strokes still filling: finish them off-screen so they're stored
      const o = unfinishedRef.current;
      unfinishedRef.current = null;
      if (o && o.src === src) adoptOrphan(o);
    };
  }, [src, smoothLoad, uploadTexture]);

  /* Recomposite + reupload whenever the committed stamp strokes, red eye
     or texRegion change (never per pointermove of a stroke being drawn) */
  useEffect(() => {
    const lu = lastUploadRef.current;
    if (lu && lu.src === srcRef.current && lu.stamp === stamp && lu.redeye === redeye && lu.texRegion === texRegion) return;
    scheduleUpload();
  }, [stamp, redeye, texRegion, scheduleUpload]);

  /* redraw (GPU-cheap: uniform update + one quad) on every adjust/mask/clipping/crop change */
  useEffect(() => { scheduleDraw(); }, [adjust, masks, maskOverlayId, origSize, showClipping, vigCrop, texRect, scheduleDraw]);

  useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (uploadRafRef.current) cancelAnimationFrame(uploadRafRef.current);
    activePendingViews.delete(viewTokenRef.current);
    updateFillBusy();
  }, []);

  return <canvas ref={canvasRef} className={className} style={style} draggable={draggable} />;
});

export {
  GLImage, MAX_STAMP_DABS, fillRedraws, AI_MODES,
  useFillsBusy, redrawFills, drainFillJobs, drainNeuralJobs,
  autoStraightenPhoto, adoptOrphan, finishOrphans,
};
