"""Prove the item row reads "19 agent tools", not "16 agent tools".

Same method as _badge_check.py: grayscale correlation over an alignment
search, validated by a CONTROL - the previous build of this video, which
is known to say 16. The control must match 16 and the new build must
match 19, or the measurement is not reading the text.

Monospace makes the two strings the same width, so width cannot
discriminate them; only the glyph pixels can.

A crop that could not be measured is a failure, never a match, and the
frame is searched for rather than assumed - see _pixels.py.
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

CANDIDATES = ["19 agent tools and an operator console",
              "16 agent tools and an operator console"]

# The row is the third item of the right-hand column, at font size 16.
# Its pixel extent was located from the bright-pixel bounds of the
# delivered frame, not assumed.
ROW_Y0, ROW_Y1 = 530, 566
DIGIT_X0, DIGIT_X1 = 1149, 1178   # the "19" / "16" glyphs

REGION = (ROW_Y0, ROW_Y1, DIGIT_X0, DIGIT_X1)


def render_reference(text, out_png):
    """Render the candidate row using the scene's own layout code.

    The reference has to land the glyphs on exactly the same pixels as
    the scene does, so the reference is built from the scene's own
    arrangement rather than from a hand-placed Text: the same three
    right-column rows, arranged the same way, moved to the same place.
    Only the last row's wording changes between candidates.
    """
    probe = VIDEO / "_row_probe.py"
    probe.write_text(
        "import sys\n"
        f"sys.path.insert(0, {str(VIDEO)!r})\n"
        "from script import TimedScene, S10\n"
        "from manim import *\n"
        "class Ref(TimedScene):\n"
        "    SCENE_ID = None\n"
        "    def pad(self):\n"
        "        pass\n"
        "    def build(self):\n"
        "        items = [\n"
        "            'Hash-linked audit chain',\n"
        "            'Buyer-side and node-side modes',\n"
        "            %r,\n"
        "        ]\n"
        "        right = VGroup(*[S10._row(s) for s in items])\n"
        "        right.arrange(DOWN, buff=0.42, aligned_edge=LEFT)\n"
        "        right.move_to(RIGHT * 3.55 + UP * 0.55)\n"
        "        self.add(right)\n" % text,
        encoding="utf-8",
    )
    subprocess.run(
        [sys.executable, "-m", "manim", "-r", "1920,1080", "--fps", "30",
         "--media_dir", "./media", "_row_probe.py", "Ref",
         "--disable_caching", "-s"],
        cwd=VIDEO, capture_output=True, text=True,
    )
    d = VIDEO / "media" / "images" / "_row_probe"
    cands = sorted(d.glob("Ref*.png"))
    if not cands:
        raise SystemExit(f"reference render failed for {text!r}")
    cands[0].replace(out_png)


def main():
    refs = {}
    full = {}
    for text in CANDIDATES:
        png = VIDEO / f"_rowref_{text[:2]}.png"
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
            print(f"  vs {t[:2]}: correlation {s:.4f}"
                  if s is not None else f"  vs {t[:2]}: could not be measured")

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
                  "(known to say 16): NO FRAME COULD BE MEASURED")
            old_scores = {t: None for t in CANDIDATES}
        else:
            print(f"\nCONTROL - the previous build of this same video "
                  f"(known to say 16): frame at t={t_old}s")
            for t, s in old_scores.items():
                print(f"  vs {t[:2]}: correlation {s:.4f}"
                      if s is not None else f"  vs {t[:2]}: could not be measured")
        control, control_score, _ = pick(old_scores)

    best_new, best_score, margin = pick(new_scores)
    checks = {
        "a frame with the row on it could be measured": best_new is not None,
        "the delivered video matches the '19 agent tools' reference":
            best_new is not None and best_new == CANDIDATES[0]
            and best_score >= MIN_CORRELATION and margin > 0.10,
        "the two candidates are clearly separated":
            margin > 0.10 and best_score >= MIN_CORRELATION,
        "the control (previous build) is available to validate the measurement":
            control_available,
        "the control (old build) matches the '16 agent tools' reference":
            control_available and control == CANDIDATES[1]
            and control_score >= MIN_CORRELATION,
    }
    ok = True
    print()
    for label, passed in checks.items():
        print(f"[{'PASS' if passed else 'FAIL'}] {label}")
        ok = ok and passed
    print("ROW CHECK:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
