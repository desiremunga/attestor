"""
Generate one narration track per scene with edge-tts, then measure each one.

Writes:
  video/audio/<scene>.mp3   the narration
  video/audio/<scene>.srt   the same narration, timed, for burning in as subtitles
  video/audio/durations.json  the measured length of each scene

The durations are what lock the Manim scene timings to the narration.
"""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from narration_copy import SCENES, VOICE, RATE  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
AUDIO = ROOT / "audio"
AUDIO.mkdir(parents=True, exist_ok=True)

PY = sys.executable


def ffprobe_duration(path: Path) -> float:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(path),
        ],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


durations = {}
for scene in SCENES:
    sid = scene["id"]
    mp3 = AUDIO / f"{sid}.mp3"
    srt = AUDIO / f"{sid}.srt"

    cmd = [
        PY, "-m", "edge_tts",
        "--voice", VOICE,
        "--text", scene["text"],
        "--write-media", str(mp3),
        "--write-subtitles", str(srt),
        # "-4%" must use the = form: a bare "-4%" is parsed as another flag.
        f"--rate={RATE}",
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0 or not mp3.exists():
        print(f"FAILED {sid}\n{result.stderr[-800:]}")
        sys.exit(1)

    d = ffprobe_duration(mp3)
    durations[sid] = round(d, 3)
    words = len(scene["text"].split())
    print(f"{sid:26s} {d:6.2f}s  {words:4d} words  {words / d * 60:5.1f} wpm")

total = sum(durations.values())
print(f"\n{'TOTAL':26s} {total:6.2f}s  ({total / 60:.2f} min)")

(AUDIO / "durations.json").write_text(json.dumps(durations, indent=2))
