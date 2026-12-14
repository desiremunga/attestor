"""Prove the on-screen badge reads 412, not 205.

Both strings are the same length in a monospace font, so the badge's
width and position cannot tell them apart, and binary ink matching is
too weak: the delivered video is H.264 compressed, which blurs the
glyph edges and moves edge pixels.

So the comparison is grayscale correlation over a small alignment
search, and the method is validated by a CONTROL: the previous build of
this same video, which is known to say 205. If the control scores "205"
as its best match and the new build scores "412" as its best, the
measurement is reading the text and not the compression.

Outputs PASS only if the new build matches 412 AND the control matches
205 AND the two are separated by a clear margin AND the frame could be
measured at all. A crop that could not be measured is a failure, never
a match.
"""
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

from _pixels import MIN_CORRELATION, WINDOW_SECONDS, digit_region, find_frame, pick

VIDEO = Path(__file__).resolve().parent
FINAL = VIDEO / "final.mp4"
# The CONTROL is the previous build of this same video. It is what proves
# the correlation is reading the TEXT and not the H.264 compression, so a
# run without it is not validated and must not report PASS.
#
# It lives OUTSIDE the repository, beside the toolchain venv, because it
# is a multi-megabyte build artefact. Set ATTESTOR_VIDEO_CONTROL to point
# somewhere else.
OLD = Path(os.environ.get(
    "ATTESTOR_VIDEO_CONTROL",
    str(Path(__file__).resolve().parents[2]
        / "attestor-video-control" / "production-final-backup.mp4"),
))

CANDIDATES = ["412 automated checks passing", "205 automated checks passing"]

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

REGION = (Y0, Y1, int(X0), int(X0) + DIGIT_PX)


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


def main():
    refs = {}
    full = {}
    for text in CANDIDATES:
        png = VIDEO / f"_ref_{text[:3]}.png"
        render_reference(text, png)
        full[text] = np.asarray(Image.open(png).convert("L")).astype(float)

    region = digit_region(full[CANDIDATES[0]], full[CANDIDATES[1]])
    if region is None:
        print("the two candidate renders are identical - the check cannot "
              "discriminate between them")
        return 1
    for text in CANDIDATES:
        refs[text] = full[text][region[0]:region[1], region[2]:region[3]]

    print(f"digit region y[{region[0]},{region[1]}] x[{region[2]},{region[3]}]"
          f"  (derived from the two candidate renders)")
    print(f"searching the last {WINDOW_SECONDS:.0f}s of each video for the frame")

    t_new, _, new_scores = find_frame(FINAL, refs, region)
    if t_new is None:
        print("\nNEW build (delivered): NO FRAME COULD BE MEASURED")
        new_scores = {t: None for t in CANDIDATES}
    else:
        print(f"\nNEW build (delivered): frame at t={t_new}s")
        for t, s in new_scores.items():
            print(f"  vs {t!r}: correlation {s:.4f}"
                  if s is not None else f"  vs {t!r}: could not be measured")

    control = None
    control_available = OLD.exists()
    if not control_available:
        print(f"\nCONTROL MISSING: {OLD}")
        print("  The control is what proves this measurement is reading the text")
        print("  and not the compression. Without it the result is NOT validated,")
        print("  so it cannot report PASS. Set ATTESTOR_VIDEO_CONTROL to the")
        print("  previous build and re-run.")
    if control_available:
        t_old, _, old_scores = find_frame(OLD, refs, region)
        if t_old is None:
            print("\nCONTROL - the previous build of this same video "
                  "(known to say 205): NO FRAME COULD BE MEASURED")
            old_scores = {t: None for t in CANDIDATES}
        else:
            print(f"\nCONTROL - the previous build of this same video "
                  f"(known to say 205): frame at t={t_old}s")
            for t, s in old_scores.items():
                print(f"  vs {t!r}: correlation {s:.4f}"
                      if s is not None else f"  vs {t!r}: could not be measured")
        control, control_score, _ = pick(old_scores)

    best_new, best_score, margin = pick(new_scores)
    checks = {
        "a frame with the badge on it could be measured": best_new is not None,
        "the delivered video matches the '412' reference":
            best_new is not None and best_new == CANDIDATES[0]
            and best_score >= MIN_CORRELATION and margin > 0.10,
        "the two candidates are clearly separated":
            margin > 0.10 and best_score >= MIN_CORRELATION,
        "the control (previous build) is available to validate the measurement":
            control_available,
        "the control (old build) matches the '205' reference":
            control_available and control == CANDIDATES[1]
            and control_score >= MIN_CORRELATION,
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
