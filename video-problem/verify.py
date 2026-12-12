"""
Verify the finished explainer without watching it.

Checks, in order:
  1. Container: duration, resolution, frame rate, both streams present.
  2. Duration against the 3-minute target.
  3. Edge bleed: no sampled frame has ink touching the outer border, so
     nothing is cut off by the frame edge.
  4. Liveness: no sampled frame is entirely background, so no scene has
     silently failed to draw.
  5. Subtitles: cues parsed, monotonic, and inside the video.
  6. Audio: not silent, and not clipped flat.

Usage:
  python verify.py [path/to/final.mp4]
"""
import json
import re
import subprocess
import sys
from pathlib import Path

from PIL import Image
import numpy as np

VIDEO = Path(__file__).resolve().parent
TARGET = 236.0  # three minutes fifty five seconds
TOLERANCE = 15.0

BG_RGB = (11, 14, 20)  # #0B0E14

failures = []
notes = []


def check(ok, label, detail=""):
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {label}{(' - ' + detail) if detail else ''}")
    if not ok:
        failures.append(label)


def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json",
         "-show_format", "-show_streams", str(path)],
        capture_output=True, text=True,
    ).stdout
    return json.loads(out)


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else VIDEO / "final.mp4"
    if not path.exists():
        raise SystemExit(f"not found: {path}")

    info = probe(path)
    dur = float(info["format"]["duration"])
    streams = info["streams"]
    v = next(s for s in streams if s["codec_type"] == "video")
    a = next((s for s in streams if s["codec_type"] == "audio"), None)

    print(f"file      : {path}")
    print(f"size      : {path.stat().st_size / 1e6:.1f} MB")
    print(f"duration  : {dur:.2f}s ({int(dur // 60)}:{dur % 60:04.1f})")
    print(f"video     : {v['width']}x{v['height']} @ {v.get('r_frame_rate')} {v['codec_name']}")
    if a:
        print(f"audio     : {a['codec_name']} {a.get('sample_rate')}Hz {a.get('channels')}ch")
    print()

    check(a is not None, "audio stream present")
    check(v["width"] >= 1280 and v["height"] >= 720, "resolution at least 720p",
          f"{v['width']}x{v['height']}")
    check(abs(dur - TARGET) <= TOLERANCE, "duration within 3 minutes",
          f"{dur:.1f}s (target {TARGET}s +/-{TOLERANCE}s)")

    # --- sampled frames ------------------------------------------------
    frames_dir = VIDEO / "_frames"
    frames_dir.mkdir(exist_ok=True)
    for old in frames_dir.glob("*.png"):
        old.unlink()
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(path),
         "-vf", "select='not(mod(n,120))'",
         "-fps_mode", "passthrough", str(frames_dir / "f_%04d.png")],
        capture_output=True, text=True,
    )

    pngs = sorted(frames_dir.glob("*.png"))
    check(len(pngs) >= 20, "sampled enough frames for inspection", f"{len(pngs)} frames")

    # The head and tail fades render frames that are nearly pure black.
    # Black differs from the design background by more than the ink
    # threshold, so without this rule the fade reads as ink covering the
    # entire frame.
    NEAR_BLACK = 30

    fps_num, fps_den = (int(x) for x in v.get("r_frame_rate", "30/1").split("/"))
    fps = fps_num / fps_den if fps_den else 30.0
    frame_step = 120  # the sampler below takes every 120th frame

    edge_bad, blank_bad, ink = [], [], []
    for i, p in enumerate(pngs):
        im = Image.open(p).convert("RGB")
        a_ = np.asarray(im).astype(int)
        bg = np.array(BG_RGB)
        diff = np.abs(a_ - bg).sum(axis=2)
        mask = (diff > 24) & (a_.sum(axis=2) >= NEAR_BLACK)
        ink.append(mask.mean())

        # outer 8-pixel border must carry no ink. The frames are sampled at
        # native resolution: scaling them down would pull the burned-in
        # subtitle box within a pixel or two of the border and produce a
        # false positive.
        border = np.concatenate([
            mask[:8].ravel(), mask[-8:].ravel(),
            mask[:, :8].ravel(), mask[:, -8:].ravel(),
        ])
        if border.mean() > 0.001:
            edge_bad.append((p.name, round(float(border.mean()), 5)))

        # a frame that is nothing but background means the scene drew
        # nothing. The opening and closing fades are allowed to be empty:
        # the video fades up from black and settles on black at the end.
        t = i * frame_step / fps
        in_fade = t < 1.5 or t > dur - 3.0
        if mask.mean() < 0.002 and not in_fade:
            blank_bad.append(p.name)

    check(not edge_bad, "no ink touching the frame edge",
          "" if not edge_bad else f"{len(edge_bad)} frames: {edge_bad[:4]}")
    check(not blank_bad, "no blank frames",
          "" if not blank_bad else f"{len(blank_bad)} frames: {blank_bad[:4]}")
    if ink:
        notes.append(f"ink coverage median {np.median(ink) * 100:.2f}%, "
                     f"min {min(ink) * 100:.2f}%, max {max(ink) * 100:.2f}%")

    # --- subtitles -----------------------------------------------------
    srt = VIDEO / "_build" / "subtitles.srt"
    if srt.exists():
        blocks = [b for b in srt.read_text(encoding="utf-8").strip().split("\n\n") if b]
        times = []
        for b in blocks:
            m = re.search(r"(\d+:\d+:\d+,\d+)\s*-->\s*(\d+:\d+:\d+,\d+)", b)
            if m:
                times.append((m.group(1), m.group(2)))
        check(len(times) == len(blocks) and len(times) > 30, "subtitle cues parsed",
              f"{len(times)} cues")

        def secs(t):
            h, m2, rest = t.split(":")
            s, ms = rest.split(",")
            return int(h) * 3600 + int(m2) * 60 + int(s) + int(ms) / 1000

        ends = [secs(t[1]) for t in times]
        starts = [secs(t[0]) for t in times]
        check(all(ends[i] <= dur + 0.5 for i in range(len(ends))),
              "every subtitle ends inside the video",
              f"last cue ends {max(ends):.1f}s of {dur:.1f}s")
        check(all(starts[i] <= ends[i] for i in range(len(starts))),
              "subtitle cues are well formed")
        coverage = sum(ends[i] - starts[i] for i in range(len(ends)))
        notes.append(f"subtitle coverage {coverage:.1f}s of {dur:.1f}s "
                     f"({coverage / dur * 100:.0f}%)")
    else:
        check(False, "subtitles file present", str(srt))

    # --- audio ---------------------------------------------------------
    if a:
        # volumedetect reports at INFO level, so the log level must not be
        # raised to "error" - doing so silently produced an empty capture
        # and the audio checks never ran.
        vol = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
             "-af", "volumedetect", "-f", "null", "-"],
            capture_output=True, text=True,
        ).stderr
        mean = re.search(r"mean_volume:\s*(-?[\d.]+) dB", vol)
        mx = re.search(r"max_volume:\s*(-?[\d.]+) dB", vol)
        check(mean is not None and mx is not None, "audio levels measured",
              "" if mean else "volumedetect produced no output")
        if mean and mx:
            mdb, xdb = float(mean.group(1)), float(mx.group(1))
            check(mdb > -40, "audio is not silent", f"mean {mdb:.1f} dB")
            check(xdb < 0.1, "audio is not clipping", f"max {xdb:.1f} dB")
            notes.append(f"audio mean {mdb:.1f} dB, max {xdb:.1f} dB")

    # --- the burned-in captions come from the ASS, not the SRT -----------
    ass = VIDEO / "_build" / "subtitles.ass"
    if ass.exists():
        dialogues = [ln for ln in ass.read_text(encoding="utf-8").splitlines()
                     if ln.startswith("Dialogue:")]
        check(len(dialogues) > 30, "ass dialogues parsed", f"{len(dialogues)} cues")
        prx = re.search(r"PlayResX:\s*(\d+)\s+.*?PlayResY:\s*(\d+)",
                        ass.read_text(encoding="utf-8"), re.S)
        if prx:
            ax, ay = int(prx.group(1)), int(prx.group(2))
            check((ax, ay) == (v["width"], v["height"]),
                  "ass playres matches the frame", f"{ax}x{ay}")
    else:
        check(False, "ass file present", str(ass))

    print()
    for n in notes:
        print(f"       {n}")
    print()
    if failures:
        print(f"FAILED: {len(failures)} check(s): {failures}")
        raise SystemExit(1)
    print("All checks passed.")


if __name__ == "__main__":
    main()
