"""Shared machinery for the video pixel proofs.

_badge_check.py and _row_check.py both compare one region of the
delivered video against a Manim-rendered reference of the same text, by
grayscale correlation over a small alignment search.

Two things have to hold for that comparison to mean anything, and both
used to be assumed rather than checked:

  1. The crop must actually contain the text. A flat region correlates
     with nothing, every candidate scores the same, and the tie used to
     be broken by dictionary order - so the check reported a match it had
     never measured. best_corr() returns None when it could not measure
     anything, and a match now requires a real number.

  2. The frame must be found, not assumed. The timestamp used to be
     hard-coded, which made the check stale the moment the scene was
     re-timed: the crop went flat and the measurement silently became
     meaningless. find_frame() searches a window of the video instead,
     so the check still works after the scene moves.

The control is a hard requirement in both checks: without a build that
is known to say the older wording, the correlation is not shown to be
reading the text rather than the H.264 compression.
"""
import subprocess

import numpy as np

# The window at the end of the video that is searched for the text.
WINDOW_SECONDS = 60.0
STEP_SECONDS = 0.5


def duration(video_path):
    """The length of the video in seconds, or 0.0 if it cannot be read."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(video_path)],
        capture_output=True, text=True).stdout.strip()
    try:
        return float(out)
    except ValueError:
        return 0.0


def crop_at(video_path, t, region):
    """The grayscale crop of `region` from the frame at time `t`.

    Returns None when the frame could not be read at all.
    """
    y0, y1, x0, x1 = region
    h, w = y1 - y0, x1 - x0
    p = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", str(video_path),
         "-frames:v", "1", "-vf", f"crop={w}:{h}:{x0}:{y0}",
         "-f", "rawvideo", "-pix_fmt", "gray", "-"],
        capture_output=True)
    if len(p.stdout) < w * h:
        return None
    return np.frombuffer(p.stdout[: w * h], dtype=np.uint8).reshape(h, w).astype(float)


def best_corr(a, b):
    """Best normalised correlation over a small alignment search.

    None when no offset could be measured, which means the crop or the
    reference is flat. A caller must treat that as 'no measurement', not
    as a score of zero.
    """
    ah, aw = a.shape
    bh, bw = b.shape
    best = None
    for dy in range(-3, 4):
        for dx in range(-4, 5):
            ys = slice(max(0, dy), min(ah, bh + dy))
            rs = slice(max(0, -dy), min(bh, bh + dy))
            xs = slice(max(0, dx), min(aw, bw + dx))
            xrs = slice(max(0, -dx), min(bw, bw + dx))
            if ys.stop - ys.start < 8 or xs.stop - xs.start < 8:
                continue
            p, q = a[ys, xs].ravel(), b[rs, xrs].ravel()
            if p.size != q.size or p.std() == 0 or q.std() == 0:
                continue
            c = float(np.corrcoef(p, q)[0, 1])
            best = c if best is None else max(best, c)
    return best


def score(crop, refs):
    """Correlate one crop against every reference."""
    if crop is None:
        return {t: None for t in refs}
    return {t: best_corr(crop, r) for t, r in refs.items()}


def pick(scores):
    """The best-scoring candidate, or None when nothing could be measured."""
    measured = {t: v for t, v in scores.items() if v is not None}
    if not measured:
        return None, 0.0
    best = max(measured, key=lambda t: measured[t])
    return best, measured[best] - min(measured.values())


def find_frame(video_path, refs, region, window=WINDOW_SECONDS, step=STEP_SECONDS):
    """Find the frame of the video that best matches one of the references.

    Returns (t, crop, scores). t is None when no frame in the window
    could be measured at all, which is a failure of the measurement and
    not a match.
    """
    dur = duration(video_path)
    best = (None, None, None, -2.0)
    t = max(0.0, dur - window)
    while t < dur - 0.25:
        crop = crop_at(video_path, t, region)
        s = score(crop, refs)
        vals = [v for v in s.values() if v is not None]
        if vals:
            top = max(vals)
            if top > best[3]:
                best = (round(t, 2), crop, s, top)
        t += step
    return best[0], best[1], best[2]
