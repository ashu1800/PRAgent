"""Score a PRAgent screenshot against a reference shot (docs/06 §5.1).

Checks, per tests/visual/regions.json:
  * colour probes: max channel diff <= thresholds.channel OR CIE76 dE <= thresholds.deltaE
  * per-region structural similarity (SSIM) >= thresholds.ssim, computed on a 4x-downscaled,
    blurred grayscale image so glyph shapes (we use different fonts on purpose) barely count
    and layout/blocks dominate.

Usage:
  python -I scripts/visual-compare.py --actual tests/visual/__out__/session-dark.png \
      --reference tests/visual/reference/code-dark.png --theme dark [--json out.json]
Exit code 0 when every check passes, 1 otherwise.
"""
import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
REGIONS = ROOT / "tests" / "visual" / "regions.json"


def hex_rgb(value):
    value = value.lstrip("#")
    return np.array([int(value[i : i + 2], 16) for i in (0, 2, 4)], dtype=float)


def srgb_to_lab(rgb):
    c = rgb / 255.0
    c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    xyz = np.array(
        [
            [0.4124, 0.3576, 0.1805],
            [0.2126, 0.7152, 0.0722],
            [0.0193, 0.1192, 0.9505],
        ]
    ) @ c
    xyz /= np.array([0.95047, 1.0, 1.08883])
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.array([116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])])


def box_mean(a, k):
    pad = k // 2
    p = np.pad(a, pad, mode="edge")
    c = np.pad(p.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    return (c[k:, k:] - c[:-k, k:] - c[k:, :-k] + c[:-k, :-k]) / (k * k)


def ssim(a, b, k=7):
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    ma, mb = box_mean(a, k), box_mean(b, k)
    va = box_mean(a * a, k) - ma * ma
    vb = box_mean(b * b, k) - mb * mb
    cov = box_mean(a * b, k) - ma * mb
    s = ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))
    return float(s.mean())


def structural(img, box):
    crop = img.crop(tuple(box)).convert("L")
    w, h = crop.size
    crop = crop.filter(ImageFilter.GaussianBlur(2)).resize((max(1, w // 4), max(1, h // 4)), Image.Resampling.BILINEAR)
    return np.asarray(crop, dtype=float)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--actual", required=True)
    ap.add_argument("--reference", required=True)
    ap.add_argument("--theme", choices=["dark", "light"], required=True)
    ap.add_argument("--json")
    args = ap.parse_args()

    spec = json.loads(REGIONS.read_text(encoding="utf-8"))
    th = spec["thresholds"]
    actual = Image.open(args.actual).convert("RGB")
    reference = Image.open(args.reference).convert("RGB")
    size = tuple(spec["viewport"])
    for name, img in (("actual", actual), ("reference", reference)):
        if img.size != size:
            print(f"{name} is {img.size}, expected {size}", file=sys.stderr)
            return 1

    report = {"probes": [], "regions": [], "pass": True}
    for probe in spec["probes"]:
        got = np.array(actual.getpixel(tuple(probe["xy"])), dtype=float)
        want = hex_rgb(probe[args.theme])
        channel = float(np.abs(got - want).max())
        delta_e = float(np.linalg.norm(srgb_to_lab(got) - srgb_to_lab(want)))
        ok = channel <= th["channel"] or delta_e <= th["deltaE"]
        report["probes"].append(
            {"name": probe["name"], "got": "#%02x%02x%02x" % tuple(int(v) for v in got), "want": probe[args.theme],
             "channel": channel, "deltaE": round(delta_e, 2), "pass": ok}
        )
        report["pass"] &= ok

    for name, box in spec["regions"].items():
        score = ssim(structural(actual, box), structural(reference, box))
        ok = score >= th["ssim"]
        report["regions"].append({"name": name, "ssim": round(score, 4), "pass": ok})
        report["pass"] &= ok

    for row in report["probes"]:
        mark = "PASS" if row["pass"] else "FAIL"
        print(f"{mark}  color  {row['name']:<18} got {row['got']} want {row['want']}  "
              f"max-channel {row['channel']:.0f}  dE {row['deltaE']}")
    for row in report["regions"]:
        mark = "PASS" if row["pass"] else "FAIL"
        print(f"{mark}  ssim   {row['name']:<18} {row['ssim']:.4f}  (>= {th['ssim']})")
    print("OVERALL", "PASS" if report["pass"] else "FAIL")

    if args.json:
        Path(args.json).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
