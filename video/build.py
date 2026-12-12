"""
Assemble the Attestor explainer into a single deliverable.

Inputs:
  media/videos/script/<quality>/S01.mp4 ... S10.mp4   the rendered scenes
  audio/<scene>.mp3                                  the narration
  audio/<scene>.srt                                  the narration, timed

Output:
  final.mp4   video + audio + burned-in subtitles

Everything is anchored to the RENDERED video timeline rather than to the
narration, because the narration sits LEAD seconds into each scene and the
rendered scene length is what the viewer actually sees. If the two ever
drifted, subtitles would slide out of sync with the voice - so the offsets
are computed from the video files, not assumed.

Usage:
  python build.py [quality]      e.g. python build.py 480p15
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "narration"))
from narration_copy import SCENES  # noqa: E402

VIDEO = Path(__file__).resolve().parent
QUALITY = sys.argv[1] if len(sys.argv) > 1 else "480p15"

LEAD = 0.20  # seconds of silence before the narration starts in each scene
BUILD = VIDEO / "_build"


def run(cmd, cwd=None):
    result = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    if result.returncode != 0:
        print(result.stdout[-3000:])
        print(result.stderr[-4000:])
        raise SystemExit(f"command failed: {' '.join(cmd[:6])} ...")
    return result


def probe(args, path):
    return subprocess.run(
        ["ffprobe", "-v", "error", *args, str(path)],
        capture_output=True, text=True,
    ).stdout.strip()


def duration(path: Path) -> float:
    return float(probe(
        ["-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1"], path))


def dims(path: Path) -> tuple[int, int]:
    out = probe(["-select_streams", "v:0", "-show_entries", "stream=width,height",
                 "-of", "default=noprint_wrappers=1:nokey=1"], path).split()
    return int(out[0]), int(out[1])


def safe_duration(path: Path):
    """Duration in seconds, or None if the file cannot be read.

    A truncated or half-written render has no duration at all, and
    float('') raises - so every probe of a possibly-damaged file goes
    through here.
    """
    try:
        return duration(path)
    except (ValueError, IndexError):
        return None


def scene_padding() -> tuple[float, float]:
    """Read LEAD and TAIL out of script.py rather than duplicating them.

    The rendered scene length is the narration length plus LEAD and TAIL.
    Copying those two numbers here would let them drift apart silently, so
    the source of truth is parsed out of the scene script.
    """
    src = (VIDEO / "script.py").read_text(encoding="utf-8")
    found = {}
    for name in ("LEAD", "TAIL"):
        m = re.search(rf"^{name}\s*=\s*([0-9.]+)", src, re.MULTILINE)
        if m:
            found[name] = float(m.group(1))
    return found.get("LEAD", LEAD), found.get("TAIL", 0.25)


def check_scenes(scene_files):
    """Refuse to build from damaged, mixed or truncated scene renders.

    The concat demuxer stream-copies, so a scene file that is truncated or
    at a different resolution yields a corrupt deliverable rather than an
    error - and the corruption only surfaces later, in the verifier or on
    the client's screen. Check the inputs before spending minutes encoding.
    """
    problems = []
    missing = [p.name for p in scene_files if not p.exists()]
    if missing:
        problems.append(f"missing scene renders: {missing}")
        return _fail(problems)

    expected = None
    for p in scene_files:
        try:
            got = dims(p)
        except (ValueError, IndexError):
            problems.append(f"{p.name}: unreadable video stream")
            continue
        if expected is None:
            expected = got
        elif got != expected:
            problems.append(
                f"{p.name}: {got[0]}x{got[1]} does not match "
                f"{expected[0]}x{expected[1]}")
        d = safe_duration(p)
        if d is None:
            problems.append(f"{p.name}: unreadable duration - truncated or corrupt")
        elif d <= 0.5:
            problems.append(f"{p.name}: no playable frames ({d:.2f}s)")

    # Every scene is padded to its narration plus LEAD and TAIL, so a scene
    # shorter than that was cut off part-way through the render.
    durations_path = VIDEO / "audio" / "durations.json"
    if durations_path.exists():
        durations = json.loads(durations_path.read_text(encoding="utf-8"))
        lead, tail = scene_padding()
        for p, scene in zip(scene_files, SCENES):
            need = durations.get(scene["id"])
            if need is None:
                continue
            floor = need + lead + tail - 0.05
            d = safe_duration(p)
            if d is None:
                continue          # already reported above
            if d < floor:
                problems.append(
                    f"{p.name}: {d:.2f}s is shorter than the "
                    f"{floor:.2f}s its narration needs")

    if problems:
        _fail(problems)


def _fail(problems):
    for line in problems:
        print(f"  - {line}")
    raise SystemExit(
        f"refusing to build: {len(problems)} scene problem(s). "
        "Re-render the affected scenes and try again.")


def stage_fonts():
    """Copy the console font into the build dir.

    libass will not resolve a Windows font path passed through a filter
    argument without escaping trouble, but it will read a directory of fonts
    handed to it as fontsdir. The copy is a build artefact, not a source
    file, and is not committed.
    """
    fonts = BUILD / "fonts"
    fonts.mkdir(parents=True, exist_ok=True)
    src = Path("C:/Windows/Fonts")
    copied = []
    for name in ("consola.ttf", "consolab.ttf", "consolai.ttf", "consolaz.ttf"):
        p = src / name
        if p.exists():
            shutil.copy2(p, fonts / name)
            copied.append(name)
    return copied


def srt_time(t: str) -> float:
    h, m, rest = t.split(":")
    s, ms = rest.split(",")
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000


def stamp(t: float) -> str:
    ms = int(round(t * 1000))
    h, ms = divmod(ms, 3600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def parse_srt(path: Path):
    """Yield (start, end, text) from an SRT file."""
    block = path.read_text(encoding="utf-8").strip().split("\n\n")
    for chunk in block:
        lines = [ln for ln in chunk.strip().splitlines() if ln.strip()]
        if len(lines) < 2:
            continue
        m = re.match(r"(\d+:\d+:\d+,\d+)\s*-->\s*(\d+:\d+:\d+,\d+)", lines[1])
        if not m:
            continue
        text = " ".join(lines[2:]).strip()
        if not text:
            continue
        yield srt_time(m.group(1)), srt_time(m.group(2)), text


def ass_time(t: float) -> str:
    """ASS timestamp: H:MM:SS.cc"""
    cs = int(round(t * 100))
    h, rem = divmod(cs, 360000)
    m, rem = divmod(rem, 6000)
    s, cs = divmod(rem, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def wrap_text(text: str, width: int) -> str:
    """Hard-wrap a caption at `width` characters, with explicit \\N breaks.

    WrapStyle 2 tells libass not to wrap on its own, so the line breaks
    here are the only ones - which is what makes the subtitle height
    predictable.
    """
    words = text.split()
    lines, cur = [], ""
    for w in words:
        if cur and len(cur) + 1 + len(w) > width:
            lines.append(cur)
            cur = w
        else:
            cur = f"{cur} {w}" if cur else w
    if cur:
        lines.append(cur)
    return r"\N".join(lines)


ASS_TEMPLATE = """[Script Info]
ScriptType: v4.00+
PlayResX: {w}
PlayResY: {h}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Consolas,{fs},&H00FFFFFF,&H00FFFFFF,&HC0000000,&HC0000000,0,0,0,0,100,100,0,0,3,1,0,2,{ml},{mr},{mv},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


def write_ass(path: Path, cues, width: int, height: int):
    """Write a self-contained ASS file.

    This exists because the `subtitles` filter converts SRT to ASS with the
    ASS default PlayRes of 384x288. libass then scales the whole script by
    the frame size ratio - 5x at 1080p - which makes the captions enormous,
    wraps them into many lines, and pushes the text off the top of the
    frame. Writing the ASS ourselves sets PlayRes to the real frame size,
    so the scale is 1 and the caption block is exactly as tall as it looks.
    """
    fs = 32
    ml = mr = 50
    mv = 20
    # Consolas advances 0.55 em, so a character is 0.55 * fs pixels wide.
    chars_per_line = int((width - ml - mr) / (0.55 * fs))
    header = ASS_TEMPLATE.format(w=width, h=height, fs=fs, ml=ml, mr=mr, mv=mv)
    lines = [header]
    for start, end, text in cues:
        body = wrap_text(text, chars_per_line).replace(",", ",")
        lines.append(f"Dialogue: 0,{ass_time(start)},{ass_time(end)},Cap,,0,0,0,,{body}\n")
    path.write_text("".join(lines), encoding="utf-8")
    return len(cues), chars_per_line, mv


def main():
    scene_dir = VIDEO / "media" / "videos" / "script" / QUALITY
    scene_files = [scene_dir / f"S{i:02d}.mp4" for i in range(1, len(SCENES) + 1)]
    check_scenes(scene_files)

    audio = VIDEO / "audio"
    for s in SCENES:
        if not (audio / f"{s['id']}.mp3").exists():
            raise SystemExit(f"missing narration: {s['id']}.mp3")

    BUILD.mkdir(exist_ok=True)
    fonts = stage_fonts()
    print(f"staged fonts: {', '.join(fonts) or 'none'}")

    # 1. Concatenate the scenes. Identical encoder settings, so this is a
    #    stream copy - no quality loss, no re-encode.
    concat_list = BUILD / "concat.txt"
    concat_list.write_text(
        "".join(f"file '{p.as_posix()}'\n" for p in scene_files), encoding="utf-8"
    )
    silent = BUILD / "video_only.mp4"
    run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
         "-i", str(concat_list), "-c", "copy", str(silent)])
    print(f"video timeline: {duration(silent):.2f}s")

    # 2. Offsets, taken from the rendered scenes.
    offsets = []
    t = 0.0
    for p in scene_files:
        d = duration(p)
        offsets.append(t)
        t += d
    total = t

    # 3. One subtitle file, offset to the video timeline.
    srt_out = BUILD / "subtitles.srt"
    cues = []
    for scene, offset in zip(SCENES, offsets):
        for start, end, text in parse_srt(audio / f"{scene['id']}.srt"):
            cues.append((offset + LEAD + start, offset + LEAD + end, text))
    cues.sort()
    srt_out.write_text(
        "\n\n".join(
            f"{i}\n{stamp(a)} --> {stamp(b)}\n{text}"
            for i, (a, b, text) in enumerate(cues, 1)
        ) + "\n",
        encoding="utf-8",
    )
    print(f"subtitles: {len(cues)} cues -> {srt_out.name}")

    # 3b. The same cues as a self-contained ASS file. The `subtitles` filter
    #     would convert the SRT itself, using the ASS default PlayRes of
    #     384x288 - libass then scales the script by 5x at 1080p and the
    #     captions overflow the top of the frame. We write the ASS with the
    #     real frame size so the scale stays at 1.
    vw = int(probe(["-select_streams", "v:0", "-show_entries", "stream=width",
                    "-of", "csv=p=0"], silent))
    vh = int(probe(["-select_streams", "v:0", "-show_entries", "stream=height",
                    "-of", "csv=p=0"], silent))
    ass_out = BUILD / "subtitles.ass"
    n_cues, cpl, mv = write_ass(ass_out, cues, vw, vh)
    print(f"ass: {n_cues} dialogues, PlayRes {vw}x{vh}, "
          f"{cpl} chars/line -> {ass_out.name}")

    # 4. Mix the narration onto the video timeline. Each scene's track is
    #    delayed to its own start, so drift cannot accumulate.
    cmd = ["ffmpeg", "-y", "-i", str(silent)]
    for s in SCENES:
        cmd += ["-i", str(audio / f"{s['id']}.mp3")]
    filters = []
    labels = []
    for i, offset in enumerate(offsets):
        ms = int(round((offset + LEAD) * 1000))
        filters.append(f"[{i + 1}:a]adelay={ms}|{ms}[d{i}]")
        labels.append(f"[d{i}]")
    filters.append("".join(labels) +
                   f"amix=inputs={len(labels)}:normalize=0:duration=longest[mixed]")
    # Burn the subtitles in, so the file carries them everywhere - a client
    # dropping it into a slide deck or a chat should see the words.
    # Relative paths keep the filter argument parsable; ffmpeg runs with the
    # build directory as its working directory.
    tail = 2.0
    filters.append(
        f"[0:v]tpad=stop_mode=clone:stop_duration={tail:.2f},"
        f"ass=filename=subtitles.ass:fontsdir=fonts[vs]"
    )
    filters.append(
        f"[vs]fade=t=in:st=0:d=0.7:color=black,"
        f"fade=t=out:st={total:.2f}:d={tail:.2f}:color=black[v]"
    )
    print(f"subtitle style: ass PlayRes {vw}x{vh}, "
          f"{cpl} chars/line, bottom margin {mv}px")

    # A draft build must never silently replace a production deliverable.
    # The quality is stamped next to the output; if the target exists and was
    # built at a different quality, the build goes to its own file instead.
    out = VIDEO / "final.mp4"
    qstamp = VIDEO / "final.mp4.quality"
    if out.exists():
        prev = qstamp.read_text(encoding="utf-8").strip() if qstamp.exists() else "unknown"
        if prev != QUALITY:
            out = VIDEO / f"final-{QUALITY}.mp4"
            print(f"WARNING: final.mp4 was built at '{prev}'. Writing "
                  f"{out.name} instead - the production deliverable is left alone.")

    # ffmpeg truncates its output file the moment it starts, so a build that
    # dies part-way through the encode leaves a truncated deliverable where
    # the finished one used to be. Encode to a temporary file and move it
    # into place only once the encode has succeeded.
    tmp = BUILD / "final.tmp.mp4"

    cmd += [
        "-filter_complex", ";".join(filters),
        "-map", "[v]", "-map", "[mixed]",
        "-c:v", "libx264", "-preset", "slow", "-crf", "19", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
        str(tmp),
    ]
    run(cmd, cwd=BUILD)
    os.replace(tmp, out)
    (VIDEO / f"{out.name}.quality").write_text(QUALITY + "\n", encoding="utf-8")

    print(f"\n{out.name}: {out.stat().st_size / 1e6:.1f} MB, {duration(out):.2f}s")
    print(f"           {out}")


if __name__ == "__main__":
    main()
