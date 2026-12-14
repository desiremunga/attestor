"""Prove the badge row in the delivered cut reads 412, not a stale count.

The comparison is grayscale correlation over a small alignment search, and
the method is validated by a CONTROL: the previous build of this same cut,
which is known to say an older number. If the control scores an older
wording as its best match and the delivered file scores 412 as its best,
the measurement is reading the text and not the H.264 compression.

TWO REGIONS, NOT ONE. The badge row is three pills laid out with Manim's
RIGHT arrangement, so the third one lands wherever the widths of the first
two put it - and those widths changed when the counts changed. The current
build's middle badge reads "10 read / 9 keyed" and the old build's read
"9 read / 8 keyed", which are a different number of glyphs wide, so the
old row sits about eight pixels to the left of the current one. One region
derived from the current layout therefore lands beside the old build's
digits instead of on them, and the control measures the gap rather than
the text.

So each video is measured against a region derived from renders of ITS OWN
layout, and the control's layout is checked against the control's own
frame before its correlation is believed.

Outputs PASS only if the delivered file matches 412 AND the control is
available AND the control's layout is confirmed AND the control matches an
OLDER wording AND the two are clearly separated AND a frame could be
measured at all. A crop that could not be measured is a failure, never
a match.

The pixel region is derived from the difference between two candidate
renders rather than hand-measured: a constant measured off one delivered
frame goes stale the moment the layout moves, and a stale region reads as
"the text is not there" rather than "the numbers here".
"""
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

# The pixel machinery is shared with ../video: both cuts are the same
# pipeline, and a fix to the correlation, the crop-size check or the
# fail-closed rules has to apply to both of them.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "video"))

from _pixels import (  # noqa: E402  # pyright: ignore[reportMissingImports]
    MIN_CORRELATION,
    crop_at,
    digit_region,
    find_frame,
    pick,
)

VIDEO = Path(__file__).resolve().parent
FINAL = VIDEO / "final.mp4"

# The CONTROL is the previous build of this same cut. It is what proves the
# correlation is reading the TEXT and not the compression, so a run without
# it is not validated and must not report PASS.
#
# It lives OUTSIDE the repository, beside the toolchain venv, because it is
# a multi-megabyte build artefact. Set ATTESTOR_VIDEO_CONTROL to point
# somewhere else.
OLD = Path(os.environ.get(
    "ATTESTOR_VIDEO_CONTROL",
    str(Path(__file__).resolve().parents[2]
        / "attestor-video-control" / "problem-final-backup.mp4"),
))

# The current wording and the two older wordings this film has shipped.
CURRENT = "412 automated checks"
HISTORICAL = ["308 automated checks", "336 automated checks"]

# The two other badges set the width of the row, which is what puts the
# third one where it is. The old build's middle badge is a glyph narrower
# on each side than the current one, which is why the two rows do not sit
# in the same place.
CURRENT_ROW = ["19 agent tools", "10 read / 9 keyed"]
HISTORICAL_ROW = ["17 agent tools", "9 read / 8 keyed"]

# The row sits at world y = -1.55 in a frame pulled back by 1.13, so
# 1080px covers 8.0 * 1.13 world units - the same camera as ../video.
PPU = 1080 / (8.0 * 1.13)
BADGE_CY = 540 + 1.55 * PPU
BADGE_H = int(0.66 * PPU)
Y0 = int(BADGE_CY - BADGE_H / 2) - 4
Y1 = int(BADGE_CY + BADGE_H / 2) + 4

# The band the whole row lives in, used to compare the LAYOUT of a video
# against a reference render of it.
BAND = (700, 760, 0, 1920)

# The badge row appears in the "what exists today" scene, which sits in the
# last third of the film. The window is wide enough to reach back to it
# after a re-timing.
WINDOW = 90.0

PROBE = """
from manim import *

BG = "#0B0E14"
BORDER = "#2C3746"
TEXT = "#E6EDF3"
MUTED = "#8494A6"
BUYER = "#4CC9F0"
NODE = "#7BD88F"


def txt(s, size=24, color=TEXT, weight=NORMAL):
    return Text(s, font="Consolas", font_size=size, color=color, weight=weight)


def badge(s, color):
    t = txt(s, 19, color, BOLD)
    return VGroup(
        RoundedRectangle(corner_radius=0.28, width=t.width + 0.80, height=0.62,
                         stroke_color=color, stroke_width=2,
                         fill_color=color, fill_opacity=0.12),
        t,
    )


def backdrop():
    return VGroup(*[
        Line(LEFT * 7.6 + RIGHT * i * 1.52 + UP * 4.25,
             LEFT * 7.6 + RIGHT * i * 1.52 - UP * 4.25,
             stroke_color=BORDER, stroke_width=1.5, stroke_opacity=0.55)
        for i in range(11)
    ])


class Ref(Scene):
    def construct(self):
        self.camera.background_color = BG
        self.camera.frame_width *= 1.13
        self.camera.frame_height *= 1.13
        self.add(backdrop())
        badges = VGroup(
            badge(%r, BUYER),
            badge(%r, MUTED),
            badge(%r, NODE),
        ).arrange(RIGHT, buff=0.38).move_to(DOWN * 1.55)
        self.add(badges)
"""


def render_reference(row, third, out_png):
    """Render the badge row with the third badge reading `third`."""
    probe = VIDEO / "_vp_badge_probe.py"
    probe.write_text(PROBE % (row[0], row[1], third), encoding="utf-8")
    subprocess.run(
        [sys.executable, "-m", "manim", "-r", "1920,1080", "--fps", "30",
         "--media_dir", "./media", "_vp_badge_probe.py", "Ref",
         "--disable_caching", "-s"],
        cwd=VIDEO, capture_output=True, text=True,
    )
    d = VIDEO / "media" / "images" / "_vp_badge_probe"
    cands = sorted(d.glob("Ref*.png"))
    if not cands:
        raise SystemExit(f"reference render failed for {third!r}")
    cands[0].replace(out_png)


def ink_groups(band, thr=90, gap=25):
    """The x-ranges of the separate blocks of ink in a horizontal band."""
    prof = (band > thr).sum(axis=0)
    idx = np.where(prof > 0)[0]
    if len(idx) == 0:
        return []
    groups = []
    start = prev = int(idx[0])
    for x in idx[1:]:
        x = int(x)
        if x - prev > gap:
            groups.append((start, prev))
            start = x
        prev = x
    groups.append((start, prev))
    return groups


def crop_of(image, region):
    y0, y1, x0, x1 = region
    return image[y0:y1, x0:x1]


def main():
    images = {}
    for row, third, tag in (
        (CURRENT_ROW, CURRENT, "cur412"),
        (CURRENT_ROW, HISTORICAL[1], "cur336"),
        (HISTORICAL_ROW, HISTORICAL[0], "hist308"),
        (HISTORICAL_ROW, HISTORICAL[1], "hist336"),
    ):
        png = VIDEO / f"_vpref_{tag}.png"
        render_reference(row, third, png)
        images[tag] = np.asarray(Image.open(png).convert("L")).astype(float)

    region_cur = digit_region(images["cur412"], images["cur336"])
    region_hist = digit_region(images["hist308"], images["hist336"])
    if region_cur is None or region_hist is None:
        print("the candidate renders are identical - the check cannot "
              "discriminate between them")
        return 1

    refs_cur = {CURRENT: crop_of(images["cur412"], region_cur),
                HISTORICAL[1]: crop_of(images["cur336"], region_cur)}
    refs_hist = {HISTORICAL[0]: crop_of(images["hist308"], region_hist),
                 HISTORICAL[1]: crop_of(images["hist336"], region_hist)}

    print(f"current  digit region y[{region_cur[0]},{region_cur[1]}] "
          f"x[{region_cur[2]},{region_cur[3]}]")
    print(f"control  digit region y[{region_hist[0]},{region_hist[1]}] "
          f"x[{region_hist[2]},{region_hist[3]}]")
    print("  (both derived from the difference between two candidate renders)")
    print(f"searching the last {WINDOW:.0f}s of each video for the frame")

    t_new, _, new_scores = find_frame(FINAL, refs_cur, region_cur, window=WINDOW)
    if t_new is None:
        print("\nDELIVERED: NO FRAME COULD BE MEASURED")
        new_scores = {t: None for t in refs_cur}
    else:
        print(f"\nDELIVERED: frame at t={t_new}s")
        for t, s in new_scores.items():
            print(f"  vs {t!r}: correlation {s:.4f}"
                  if s is not None else f"  vs {t!r}: could not be measured")

    control_available = OLD.exists()
    layout_ok = False
    old_scores = {t: None for t in refs_hist}
    if not control_available:
        print(f"\nCONTROL MISSING: {OLD}")
        print("  The control is what proves this measurement is reading the text")
        print("  and not the compression. Without it the result is NOT validated,")
        print("  so it cannot report PASS. Set ATTESTOR_VIDEO_CONTROL to the")
        print("  previous build and re-run.")
    else:
        t_old, _, old_scores = find_frame(OLD, refs_hist, region_hist, window=WINDOW)
        if t_old is None:
            print("\nCONTROL - the previous build of this same cut: "
                  "NO FRAME COULD BE MEASURED")
        else:
            print(f"\nCONTROL - the previous build of this same cut: "
                  f"frame at t={t_old}s")
            for t, s in old_scores.items():
                print(f"  vs {t!r}: correlation {s:.4f}"
                      if s is not None else f"  vs {t!r}: could not be measured")

            # The control is only believable if the layout it is measured
            # against is the layout it was built with. Compare the ink
            # blocks of the control's badge band with the reference render.
            band = crop_at(OLD, t_old, BAND)
            if band is None:
                print("  the control's badge band could not be measured")
            else:
                got = ink_groups(band)
                want = ink_groups(crop_of(images["hist308"], BAND))
                print(f"  layout check - control badge blocks: {got}")
                print(f"               reference badge blocks: {want}")
                if got and want and got[-1] == want[-1]:
                    layout_ok = True
                    print("  the control's badge row is where the reference "
                          "puts it")
                else:
                    print("  the control's badge row does NOT match the "
                          "reference layout - the control cannot be measured "
                          "against this region")

    best_new, new_score, new_margin = pick(new_scores)
    best_old, old_score, _ = pick(old_scores)

    checks = {
        "a frame with the badge row on it could be measured":
            best_new is not None,
        "the delivered video matches the '412 automated checks' reference":
            best_new is not None and best_new == CURRENT
            and new_score >= MIN_CORRELATION and new_margin > 0.10,
        "the candidates are clearly separated":
            new_margin > 0.10 and new_score >= MIN_CORRELATION,
        "the control (previous build) is available to validate the measurement":
            control_available,
        "the control's badge row matches the reference layout":
            layout_ok,
        "the control (previous build) matches an OLDER wording":
            control_available and best_old is not None and best_old != CURRENT
            and old_score >= MIN_CORRELATION,
    }
    ok = True
    print()
    for label, passed in checks.items():
        print(f"[{'PASS' if passed else 'FAIL'}] {label}")
        ok = ok and passed
    if best_old is not None:
        print(f"\nthe control's best match was {best_old!r} at {old_score:.4f}")
    print("BADGE CHECK:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
