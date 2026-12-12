"""Confirm the 'By Desire Munga' credit is visible in the delivered video.

The credit is a single Manim Text mobject, so in the shipped frame it must
appear as one continuous run of bright text ~700px wide and ~79px tall,
centred horizontally and sitting below the vertical centre. The expected
numbers come from measuring the same Text object at render time, so this
is a measurement of the deliverable, not a guess.

Brightness, not "differs from background", is the discriminator: the
backdrop grid differs from the background by more than a threshold, so a
difference test merges the grid with the text and cannot separate them.
"""
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image

VIDEO = Path(__file__).resolve().parent
FINAL = VIDEO / "final-1080p30.mp4"

EXPECTED_W = 700
EXPECTED_H = 79
EXPECTED_CX = 960
EXPECTED_CY = 641


def main():
    frames = VIDEO / "_creditframes"
    frames.mkdir(exist_ok=True)
    for old in frames.glob("*.png"):
        old.unlink()
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-sseof", "-8", "-i", str(FINAL),
         "-vf", "fps=10", str(frames / "c_%03d.png")],
        capture_output=True, text=True,
    )
    pngs = sorted(frames.glob("*.png"))
    print(f"tail frames sampled: {len(pngs)}")

    best = None
    for p in pngs:
        im = np.asarray(Image.open(p).convert("RGB")).astype(int)
        bright = im.sum(axis=2) > 450
        rows = np.where(bright.any(axis=1))[0]
        if len(rows) == 0:
            continue
        bands, start, prev = [], rows[0], rows[0]
        for r in rows[1:]:
            if r - prev > 15:
                bands.append((start, prev))
                start = r
            prev = r
        bands.append((start, prev))
        for y0, y1 in bands:
            h = y1 - y0
            if not (40 <= h <= 120):
                continue
            cols = np.where(bright[y0:y1 + 1].any(axis=0))[0]
            w = cols.max() - cols.min()
            if w < 300:
                continue
            cand = dict(frame=p.name, x0=int(cols.min()), x1=int(cols.max()),
                        y0=int(y0), y1=int(y1), w=int(w), h=int(h),
                        cx=float((cols.max() + cols.min()) / 2),
                        cy=float((y0 + y1) / 2))
            if best is None or cand["w"] > best["w"]:
                best = cand

    if best is None:
        print("FAIL: no bright run shaped like the credit")
        return 1

    print(f"credit run: {best}")
    checks = {
        "width matches the rendered text (700px)":
            abs(best["w"] - EXPECTED_W) <= 0.05 * EXPECTED_W,
        "height matches the rendered text (79px)":
            abs(best["h"] - EXPECTED_H) <= 0.25 * EXPECTED_H,
        "centred horizontally":
            abs(best["cx"] - EXPECTED_CX) <= 15,
        "sits below the vertical centre":
            abs(best["cy"] - EXPECTED_CY) <= 15,
    }
    ok = True
    for label, passed in checks.items():
        print(f"[{'PASS' if passed else 'FAIL'}] {label}")
        ok = ok and passed
    print("CREDIT CHECK:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
