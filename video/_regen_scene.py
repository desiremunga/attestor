"""Regenerate one narration scene and update durations.json.

The production explainer video states the tool count and the check count
out loud. Both moved after the video was built, so scene 10 has to be
re-narrated and re-rendered. Everything else is left alone.
"""
import json
import subprocess
import sys
from pathlib import Path

VIDEO = Path(__file__).resolve().parent
sys.path.insert(0, str(VIDEO / "narration"))
from narration_copy import SCENES, VOICE, RATE  # noqa: E402

TARGET = sys.argv[1]
AUDIO = VIDEO / "audio"
PY = sys.executable

scene = next(s for s in SCENES if s["id"] == TARGET)
mp3 = AUDIO / f"{TARGET}.mp3"
srt = AUDIO / f"{TARGET}.srt"

cmd = [PY, "-m", "edge_tts", "--voice", VOICE, "--text", scene["text"],
       "--write-media", str(mp3), "--write-subtitles", str(srt),
       f"--rate={RATE}"]
result = subprocess.run(cmd, capture_output=True, text=True)
if result.returncode != 0 or not mp3.exists():
    print(f"FAILED {TARGET}\n{result.stderr[-1500:]}")
    raise SystemExit(1)

out = subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries", "format=duration",
     "-of", "default=noprint_wrappers=1:nokey=1", str(mp3)],
    capture_output=True, text=True, check=True).stdout.strip()
d = round(float(out), 3)

durations = json.loads((AUDIO / "durations.json").read_text())
old = durations.get(TARGET)
durations[TARGET] = d
(AUDIO / "durations.json").write_text(json.dumps(durations, indent=2))
print(f"{TARGET}: {old}s -> {d}s")
print(f"total: {sum(durations.values()):.2f}s "
      f"({sum(durations.values()) / 60:.2f} min)")
