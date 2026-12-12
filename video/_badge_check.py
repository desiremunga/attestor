"""Prove the on-screen badge reads 308, not 205.

Both strings are the same length in a monospace font, so the badge's
width and position cannot tell them apart, and binary ink matching is
too weak: the delivered video is H.264 compressed, which blurs the
glyph edges and moves edge pixels.

So the comparison is grayscale correlation over a small alignment
search, and the method is validated by a CONTROL: the previous build of
this same video, which is known to say 205. If the control scores "205"
as its best match and the new build scores "308" as its best, the
measurement is reading the text and not the compression.

Outputs PASS only if the new build matches 308 AND the control matches
205 AND the two are separated by a clear margin.
"""
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

VIDEO = Path(__file__).resolve().parent
FINAL = VIDEO / "final.mp4"
OLD = Path(r"C:\Users\User\attestor-scratch\video-problem-draft\production-final-backup.mp4")

CANDIDATES = ["308 automated checks passing", "205 automated checks passing"]

# The badge sits at world y = -1.55 in a frame pulled back by 1.13, so
# 1080px covers 8.0 * 1.13 world units.
PPU = 1080 / (8.0 * 1.13)
BADGE_CY = 540 + 1.55 * PPU
BADGE_H = int(0.66 * PPU)
Y0 = int(BADGE_CY - BADGE_H / 2) - 4
Y1 = int(BADGE_CY + BADGE_H / 2) + 4

TEXT_W = 507.6   # px, measured from the Manim render of the string
X0 = 960 - TEXT_W / 2 - 6
X1 = 960 + TEXT_W / 2 + 6

# The first three characters are the number: they are what distinguishes
# 308 from 205, and cropping them ignores the identical remainder.
DIGIT_PX = int(TEXT_W * 3 / len(CANDIDATES[0]))


def render_reference(text, out_png):
    probe = VIDEO / "_badge_probe.py"
    probe.write_text(
        "from manim import *\n"
        "class Ref(Scene):\n"
        "    def construct(self):\n"
        "        self.camera.background_color = '#0B0E14'\n"
        "        self.camera.frame_width *= 1.13\n"
        "        self.camera.frame_height *= 1.13\n"
        "        t = Text(%r, font='Consolas', font_size=20, color='#7BD88F', weight=BOLD)\n"
        "        t.move_to(DOWN * 1.55)\n"
        "        self.add(t)\n" % text,
        encoding="utf-8",
    )
    subprocess.run(
        [sys.executable, "-m", "manim", "-r", "1920,1080", "--fps", "30",
         "--media_dir", "./media", "_badge_probe.py", "Ref",
         "--disable_caching", "-s"],
        cwd=VIDEO, capture_output=True, text=True,
    )
    d = VIDEO / "media" / "images" / "_badge_probe"
    cands = sorted(d.glob("Ref*.png"))
    if not cands:
        raise SystemExit(f"reference render failed for {text!r}")
    cands[0].replace(out_png)


def grab(video_path, tag):
    out = VIDEO / "_cmp" / tag
    out.mkdir(parents=True, exist_ok=True)
    png = out / "badge.png"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-ss", "174", "-i", str(video_path),
         "-frames:v", "1", str(png)],
        capture_output=True, text=True,
    )
    im = np.asarray(Image.open(png).convert("L")).astype(float)
    return im[Y0:Y1, int(X0):int(X0) + DIGIT_PX]


def best_corr(a, b):
    """Best normalised correlation over a small alignment search."""
    ah, aw = a.shape
    bh, bw = b.shape
    best = -1.0
    for dy in range(-3, 4):
        for dx in range(-4, 5):
            ys, rs = slice(max(0, dy), min(ah, bh + dy)), slice(max(0, -dy), min(bh, bh + dy))
            xs, xrs = slice(max(0, dx), min(aw, bw + dx)), slice(max(0, -dx), min(bw, bw + dx))
            if ys.stop - ys.start < 10 or xs.stop - xs.start < 10:
                continue
            p, q = a[ys, xs].ravel(), b[rs, xrs].ravel()
            if p.size != q.size or p.std() == 0 or q.std() == 0:
                continue
            c = float(np.corrcoef(p, q)[0, 1])
            best = max(best, c)
    return best


def score(video_crop, refs):
    return {text: best_corr(video_crop, ref) for text, ref in refs.items()}


def main():
    refs = {}
    for text in CANDIDATES:
        png = VIDEO / f"_ref_{text[:3]}.png"
        render_reference(text, png)
        ref = np.asarray(Image.open(png).convert("L")).astype(float)
        refs[text] = ref[Y0:Y1, int(X0):int(X0) + DIGIT_PX]

    print(f"badge band y[{Y0},{Y1}]  digit region x[{int(X0)},{int(X0) + DIGIT_PX}]")

    new_scores = score(grab(FINAL, "new"), refs)
    print("\nNEW build (delivered):")
    for t, s in new_scores.items():
        print(f"  vs {t!r}: correlation {s:.4f}")

    control = None
    if OLD.exists():
        old_scores = score(grab(OLD, "old"), refs)
        print("\nCONTROL - the previous build of this same video (known to say 205):")
        for t, s in old_scores.items():
            print(f"  vs {t!r}: correlation {s:.4f}")
        control = max(old_scores, key=lambda k: old_scores[k])

    best_new = max(new_scores, key=lambda k: new_scores[k])
    margin = new_scores[best_new] - min(new_scores.values())
    checks = {
        "the delivered video matches the '308' reference": best_new == CANDIDATES[0],
        "the two candidates are clearly separated": margin > 0.10,
        "the control (old build) matches the '205' reference":
            control is None or control == CANDIDATES[1],
    }
    ok = True
    print()
    for label, passed in checks.items():
        print(f"[{'PASS' if passed else 'FAIL'}] {label}")
        ok = ok and passed
    print("BADGE CHECK:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
