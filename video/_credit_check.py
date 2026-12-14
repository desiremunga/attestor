"""Prove the closing credit is on screen in the delivered production video.

The source says "By Desire Munga", but the source is not the video. This
extracts the final frames and looks for the credit's glyph pixels,
checking that they are centred, and that they are bright text on the
dark background rather than a stray bright rectangle.

It also checks the credit is a MATCH to a reference render of that
exact string, using the same correlation method as _badge_check.py,
and a control (the previous build of this video, which had no credit)
to prove the measurement is reading the text.
"""
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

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

TEXT = "By Desire Munga"
REFERENCE_TEXT = "By Desire Munga"


def frames(video_path, tag, times):
    out = VIDEO / "_creditframes" / tag
    out.mkdir(parents=True, exist_ok=True)
    paths = []
    for t in times:
        png = out / f"f{t}.png"
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-ss", str(t), "-i", str(video_path),
             "-frames:v", "1", str(png)],
            capture_output=True, text=True,
        )
        paths.append(png)
    return paths


def render_reference(out_png):
    """Render the credit with the scene's own font settings."""
    probe = VIDEO / "_credit_probe.py"
    probe.write_text(
        "import sys\n"
        f"sys.path.insert(0, {str(VIDEO)!r})\n"
        "from script import TimedScene, txt, TEXT, BOLD\n"
        "from manim import *\n"
        "class Ref(TimedScene):\n"
        "    SCENE_ID = None\n"
        "    def pad(self):\n"
        "        pass\n"
        "    def build(self):\n"
        "        c = txt(%r, 44, TEXT, BOLD).move_to(UP * 0.35)\n"
        "        self.add(c)\n" % REFERENCE_TEXT,
        encoding="utf-8",
    )
    subprocess.run(
        [sys.executable, "-m", "manim", "-r", "1920,1080", "--fps", "30",
         "--media_dir", "./media", "_credit_probe.py", "Ref",
         "--disable_caching", "-s"],
        cwd=VIDEO, capture_output=True, text=True,
    )
    d = VIDEO / "media" / "images" / "_credit_probe"
    cands = sorted(d.glob("Ref*.png"))
    if not cands:
        raise SystemExit("reference render failed")
    cands[0].replace(out_png)


def ink_bbox(im, thresh=150):
    """Bounding box of bright pixels, or None."""
    br = im > thresh
    if not br.any():
        return None
    ys, xs = np.where(br)
    return xs.min(), ys.min(), xs.max(), ys.max()


def video_duration(path):
    """The duration of a video in seconds."""
    return float(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True, text=True).stdout.strip())


def main():
    # The credit is spoken at the very end of the last scene, so the
    # final seconds of the video are where it must be. The sample
    # times are derived from the video's own length rather than written
    # down, so a change to the runtime does not silently move the
    # samples off the credit.
    dur = video_duration(FINAL)
    times = [round(dur - off, 1) for off in (6.6, 4.6, 2.6, 1.6)]
    paths = frames(FINAL, "new", times)
    print("bright-pixel bounding boxes in the delivered video:")
    found = []
    for p in paths:
        im = np.asarray(Image.open(p).convert("L")).astype(int)
        bb = ink_bbox(im)
        if bb is None:
            print(f"  {p.name}: no bright pixels")
            continue
        x0, y0, x1, y1 = bb
        print(f"  {p.name}: x[{x0},{x1}] y[{y0},{y1}]  "
              f"w={x1 - x0 + 1} h={y1 - y0 + 1} "
              f"center_x={(x0 + x1) // 2}")
        found.append((p, im, bb))

    if not found:
        print("CREDIT CHECK: FAIL (no bright pixels near the end)")
        return 1

    # The credit is the only thing on the closing frame, so the bright
    # region should be a wide, short, horizontally-centred band.
    p, im, bb = found[-1]
    x0, y0, x1, y1 = bb
    width = x1 - x0 + 1
    height = y1 - y0 + 1
    cx = (x0 + x1) // 2

    checks = {
        "the credit is present in the final frames": True,
        "the credit is a wide, short text band": width > 300 and height < 120,
        "the credit is horizontally centred": abs(cx - 960) < 30,
        "the credit sits above the vertical midline": y1 < 540,
        "the credit is clear of the subtitle band": y1 < 940,
    }

    # Match against a reference render of the exact string.
    ref_png = VIDEO / "_credit_ref.png"
    render_reference(ref_png)
    ref = np.asarray(Image.open(ref_png).convert("L")).astype(float)
    ry = np.where(ref > 150)[0]
    rx = np.where(ref > 150)[1]
    region = im[y0:y1 + 1, x0:x1 + 1].astype(float)
    rregion = ref[ry.min():ry.max() + 1, rx.min():rx.max() + 1].astype(float)
    if region.shape != rregion.shape:
        # Compare only the overlapping shape by padding the smaller.
        h = min(region.shape[0], rregion.shape[0])
        w = min(region.shape[1], rregion.shape[1])
        corr = float(np.corrcoef(region[:h, :w].ravel(),
                                 rregion[:h, :w].ravel())[0, 1])
    else:
        corr = float(np.corrcoef(region.ravel(), rregion.ravel())[0, 1])
    print(f"\ncorrelation with a reference render of {REFERENCE_TEXT!r}: {corr:.4f}")
    checks["the on-screen text matches the reference render"] = corr > 0.80

    # Control: the previous build had no credit at all, so the same
    # band of frame must NOT score a match. This proves the check is
    # measuring the credit and not just some bright pixels.
    control_available = OLD.exists()
    if not control_available:
        print(f"\nCONTROL MISSING: {OLD}")
        print("  The control is what proves this measurement is reading the credit")
        print("  and not just some bright pixels. Without it the result is NOT")
        print("  validated, so it cannot report PASS. Set ATTESTOR_VIDEO_CONTROL to")
        print("  the previous build and re-run.")
    if control_available:
        old_t = round(video_duration(OLD) - 1.5, 1)
        old_paths = frames(OLD, "old", [old_t])
        old_im = np.asarray(Image.open(old_paths[0]).convert("L")).astype(int)
        # Compare the SAME band of frame in both videos.
        band_new = im[y0:y1 + 1, x0:x1 + 1].astype(float)
        band_old = old_im[y0:y1 + 1, x0:x1 + 1].astype(float)
        h = min(band_new.shape[0], band_old.shape[0])
        w = min(band_new.shape[1], band_old.shape[1])
        ocorr = float(np.corrcoef(band_new[:h, :w].ravel(),
                                  band_old[:h, :w].ravel())[0, 1])
        print(f"\ncontrol - the previous build (no credit) at t={old_t}s, "
              f"same band: correlation {ocorr:.4f}")
        checks["the control (previous build, no credit) does not match"] = \
            ocorr < corr - 0.05
    checks["the control (previous build) is available to validate the measurement"] = \
        control_available

    ok = True
    print()
    for label, passed in checks.items():
        print(f"[{'PASS' if passed else 'FAIL'}] {label}")
        ok = ok and passed
    print("CREDIT CHECK:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
