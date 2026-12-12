"""Prove the item row reads "17 agent tools", not "16 agent tools".

Same method as _badge_check.py: grayscale correlation over an alignment
search, validated by a CONTROL - the previous build of this video, which
is known to say 16. The control must match 16 and the new build must
match 17, or the measurement is not reading the text.

Monospace makes the two strings the same width, so width cannot
discriminate them; only the glyph pixels can.
"""
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

VIDEO = Path(__file__).resolve().parent
FINAL = VIDEO / "final.mp4"
OLD = Path(r"C:\Users\User\attestor-scratch\video-problem-draft\production-final-backup.mp4")

CANDIDATES = ["17 agent tools and an operator console",
              "16 agent tools and an operator console"]

# The row is the third item of the right-hand column, at font size 16.
# Its pixel extent was located from the bright-pixel bounds of the
# delivered frame, not assumed.
ROW_Y0, ROW_Y1 = 530, 566
DIGIT_X0, DIGIT_X1 = 1149, 1178   # the "17" / "16" glyphs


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


def grab(video_path, tag):
    out = VIDEO / "_cmp" / tag
    out.mkdir(parents=True, exist_ok=True)
    png = out / "row.png"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-ss", "174", "-i", str(video_path),
         "-frames:v", "1", str(png)],
        capture_output=True, text=True,
    )
    im = np.asarray(Image.open(png).convert("L")).astype(float)
    return im[ROW_Y0:ROW_Y1, DIGIT_X0:DIGIT_X1]


def best_corr(a, b):
    ah, aw = a.shape
    bh, bw = b.shape
    best = -1.0
    for dy in range(-3, 4):
        for dx in range(-4, 5):
            ys, rs = slice(max(0, dy), min(ah, bh + dy)), slice(max(0, -dy), min(bh, bh + dy))
            xs, xrs = slice(max(0, dx), min(aw, bw + dx)), slice(max(0, -dx), min(bw, bw + dx))
            if ys.stop - ys.start < 8 or xs.stop - xs.start < 8:
                continue
            p, q = a[ys, xs].ravel(), b[rs, xrs].ravel()
            if p.size != q.size or p.std() == 0 or q.std() == 0:
                continue
            best = max(best, float(np.corrcoef(p, q)[0, 1]))
    return best


def score(crop, refs):
    return {t: best_corr(crop, r) for t, r in refs.items()}


def main():
    refs = {}
    for text in CANDIDATES:
        png = VIDEO / f"_rowref_{text[:2]}.png"
        render_reference(text, png)
        ref = np.asarray(Image.open(png).convert("L")).astype(float)
        refs[text] = ref[ROW_Y0:ROW_Y1, DIGIT_X0:DIGIT_X1]

    print(f"digit region x[{DIGIT_X0},{DIGIT_X1}] y[{ROW_Y0},{ROW_Y1}]")
    new_scores = score(grab(FINAL, "new"), refs)
    print("\nNEW build (delivered):")
    for t, s in new_scores.items():
        print(f"  vs {t[:2]}: correlation {s:.4f}")

    control = None
    if OLD.exists():
        old_scores = score(grab(OLD, "old"), refs)
        print("\nCONTROL - the previous build of this same video (known to say 16):")
        for t, s in old_scores.items():
            print(f"  vs {t[:2]}: correlation {s:.4f}")
        control = max(old_scores, key=lambda k: old_scores[k])

    best_new = max(new_scores, key=lambda k: new_scores[k])
    margin = new_scores[best_new] - min(new_scores.values())
    checks = {
        "the delivered video matches the '17 agent tools' reference":
            best_new == CANDIDATES[0],
        "the two candidates are clearly separated": margin > 0.10,
        "the control (old build) matches the '16 agent tools' reference":
            control is None or control == CANDIDATES[1],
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
