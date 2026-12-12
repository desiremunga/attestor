"""Capture word-level timings for one narration scene.

The burned-in subtitles are sentence-level, which is right for reading
but too coarse to time a visual: a closing credit has to appear while
the name is being spoken, and the sentence cue only says when the
sentence starts.

This asks the same TTS service for WordBoundary events instead of
SentenceBoundary events. That is a second request for the same text, so
the two could in principle disagree. They are checked against each
other: the first word of every sentence in the saved SRT must land on
the same timestamp as the corresponding sentence in the word stream.
If the service ever stops being deterministic, this fails loudly
rather than silently anchoring the visuals to the wrong moments.

Each scene's entry also records the hash of the narration text it was
captured from. A re-worded scene would otherwise keep its old timings,
and the visuals would then be anchored to the wrong moments - silently,
because the timings still parse and still look plausible. script.py
compares the two and refuses to use a stale entry.

Word offsets are written to audio/words.json, keyed by scene id:

    {"10_close": {"sha256": "...", "words": {"By": 17.133, ...}}}
"""
import asyncio
import hashlib
import json
import re
import sys
from pathlib import Path

import edge_tts

VIDEO = Path(__file__).resolve().parent.parent
AUDIO = VIDEO / "audio"
sys.path.insert(0, str(VIDEO / "narration"))
from narration_copy import SCENES, VOICE, RATE  # noqa: E402


def text_sha256(text: str) -> str:
    """The fingerprint of the narration a set of timings belongs to."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def srt_time(t: str) -> float:
    h, m, rest = t.split(":")
    s, ms = rest.split(",")
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000


def srt_cues(path: Path):
    """(start, text) for each cue in an SRT file."""
    out = []
    for chunk in path.read_text(encoding="utf-8").strip().split("\n\n"):
        lines = [ln for ln in chunk.strip().splitlines() if ln.strip()]
        if len(lines) < 2:
            continue
        m = re.match(r"(\d+:\d+:\d+,\d+)\s*-->\s*(\d+:\d+:\d+,\d+)", lines[1])
        if not m:
            continue
        out.append((srt_time(m.group(1)), " ".join(lines[2:]).strip()))
    return out


async def word_offsets(scene) -> list[tuple[float, str]]:
    comm = edge_tts.Communicate(scene["text"], VOICE, rate=RATE,
                                 boundary="WordBoundary")
    marks = []
    async for chunk in comm.stream():
        if chunk.get("type") == "WordBoundary":
            marks.append((chunk["offset"] / 1e7, chunk["text"]))
    return marks


def capture(scene) -> dict:
    """Capture and validate the word timings for one scene."""
    target = scene["id"]
    marks = asyncio.run(word_offsets(scene))
    if not marks:
        raise SystemExit(f"no word boundaries returned for {target}")

    # Cross-check the two requests against each other.
    #
    # The saved SRT is sentence-level and the word stream is word-level,
    # so they cannot be compared cue for cue. They CAN be compared in
    # time: the concatenated SRT words and the word stream must be the
    # same words in the same order, and the first word of every SRT cue
    # must land on the same timestamp as that cue's start.
    cues = srt_cues(AUDIO / f"{target}.srt")
    stream_words = [m[1] for m in marks]

    # The SRT keeps sentence punctuation ("works.") and the word stream
    # does not ("works"), so the comparison is on the bare words.
    def bare(w):
        return w.strip(".,;:!?\"'").lower()

    srt_words = []
    cue_first_index = []
    for cue_start, cue_text in cues:
        cue_words = cue_text.split()
        cue_first_index.append((cue_start, len(srt_words)))
        srt_words.extend(cue_words)

    if [bare(w) for w in srt_words] != [bare(w) for w in stream_words]:
        for i, (a, b) in enumerate(zip(srt_words, stream_words)):
            if bare(a) != bare(b):
                raise SystemExit(
                    f"{target}: word {i} is {a!r} in the SRT but {b!r} in "
                    f"the word stream - the two TTS requests disagree")

    for cue_start, idx in cue_first_index:
        if abs(marks[idx][0] - cue_start) > 0.05:
            raise SystemExit(
                f"{target}: {marks[idx][1]!r} starts at {marks[idx][0]:.3f}s "
                f"in the word stream but its sentence starts at "
                f"{cue_start:.3f}s in the SRT - the two TTS requests are "
                f"not aligned")

    # A repeated word would overwrite its own earlier timestamp, so keep
    # the FIRST occurrence, which is the one aligned with the SRT.
    words = {}
    for off, word in marks:
        words.setdefault(word, round(off, 3))

    return {"sha256": text_sha256(scene["text"]), "words": words}


def main():
    target = sys.argv[1] if len(sys.argv) > 1 else "all"
    wanted = SCENES if target == "all" else [
        s for s in SCENES if s["id"] == target
    ]
    if not wanted:
        raise SystemExit(f"no scene called {target!r}")

    path = AUDIO / "words.json"
    data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    for scene in wanted:
        entry = capture(scene)
        data[scene["id"]] = entry
        words = entry["words"]
        first, last = list(words)[0], list(words)[-1]
        print(f"{scene['id']:26s} {len(words):3d} words  "
              f"'{first}' at {words[first]:.3f}s, "
              f"'{last}' at {words[last]:.3f}s")

    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    print(f"\nwrote {path.name} ({len(data)} scene(s))")


if __name__ == "__main__":
    main()
