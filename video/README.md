# Attestor explainer video

A three-minute animated explainer of what Attestor is and does it. Built
with [Manim](https://www.manim.community/) for the visuals and
[edge-tts](https://github.com/rany2/edge-tts) for the narration.

```
final.mp4          the deliverable (1920x1080, burned-in subtitles)
```

## How it is built

The narration comes first. `narration/narration_copy.py` holds the copy,
one entry per scene, and `narration/generate.py` turns it into one MP3 and
one SRT per scene using Edge TTS, then writes the measured durations to
`audio/durations.json`.

`script.py` renders the visuals. Each scene reads its own measured
duration and pads itself to exactly that length, so the words and the
animations are locked together instead of being aligned by hand. Change a
line of narration and the scene that carries it re-times itself.

`build.py` stitches the ten rendered scenes together, mixes the narration
onto the video timeline, and burns the subtitles in.

`verify.py` checks the result without needing to watch it: duration
against the three-minute target, ink bleeding off the frame edge, blank
frames, subtitle cue integrity, and audio levels.

## Running it

```bash
python -m venv .venv && .venv/Scripts/pip install manim edge-tts pillow numpy
.venv/Scripts/python narration/generate.py
.venv/Scripts/python -m manim -r 1920,1080 --fps 30 --media_dir ./media script.py \
    S01 S02 S03 S04 S05 S06 S07 S08 S09 S10
.venv/Scripts/python build.py 1080p30
.venv/Scripts/python verify.py
```

`build.py` writes `final.mp4` to the `video/` directory.

### A draft build will not overwrite the production deliverable

`build.py` records the quality it built in `final.mp4.quality`. If `final.mp4`
already exists and was built at a *different* quality, the build is redirected
to `final-<quality>.mp4` and says so:

```
WARNING: final.mp4 was built at '1080p30'. Writing final-480p15.mp4
instead - the production deliverable is left alone.
```

This matters because the two builds write into the same `_build/` staging
directory, and a stray draft build that lands after the production one would
otherwise replace a finished client deliverable with a low-resolution
preview — silently, because nothing about the file name says which is which.
If you *do* want to replace the deliverable, delete `final.mp4` and its
`.quality` stamp first.

The build is **deterministic**: rebuilding from the same scene renders,
narration and sources reproduced the output byte-for-byte in size (8,399,980
bytes) with identical verifier metrics — same ink coverage, same subtitle
coverage, same audio levels. A changed deliverable means a changed input.

### The build refuses damaged inputs

The concat demuxer stream-copies, so a truncated or mismatched scene render
produces a **corrupt** deliverable rather than an error — and the corruption
only surfaces later, in the verifier or on the client's screen. `build.py`
checks every scene before it spends minutes encoding:

- the file exists;
- every scene has the same resolution as the first (a stray 480p15 scene in
  a 1080p30 set is caught here);
- every scene has a readable, non-zero duration (a truncated render has *no*
  duration, so `float('')` throws — the probe returns `None` instead);
- every scene is at least as long as its narration plus the `LEAD` and `TAIL`
  padding from `script.py`, so a render cut off part-way is caught.

It prints what is wrong and stops:

```
  - S05.mp4: 854x480 does not match 1920x1080
refusing to build: 1 scene problem(s). Re-render the affected scenes and try again.
```

`LEAD` and `TAIL` are parsed out of `script.py` rather than copied, so the
two cannot drift apart.

### The deliverable is replaced atomically

ffmpeg truncates its output file the instant it starts. Writing straight to
`final.mp4` means a build that dies part-way through the encode leaves a
**truncated deliverable** where the finished one used to be — the file still
exists, still opens, and is now wrong.

`build.py` therefore encodes to `_build/final.tmp.mp4` and moves it into
place with `os.replace()` only after ffmpeg exits successfully. A killed or
failed build leaves the previous deliverable exactly as it was.

Verified by killing a build mid-encode (frame 4494, 6.8 MB written): the
partial landed in `_build/final.tmp.mp4` and `final.mp4` kept its md5
`85d740e89c34a466d01425275c963e85` and its full 8,399,980 bytes.

The tmp file lives under `_build/`, which is already gitignored.

## Things that will bite you

- **`always_redraw` plus `FadeOut` is a trap.** Manim re-adds the redrawn
  mobject every frame, so fading one out grows the scene list without
  bound. Use discrete elements instead of a live counter.
- **Scene contents are not all `VMobject`.** Manim keeps empty `Mobject`
  placeholders in `self.mobjects`; grouping the list straight into a
  `VGroup` raises a `TypeError`.
- **Don't name a local variable after a module-level function.** `build.py` has
  a `stamp(t)` helper that formats SRT timestamps. Assigning `stamp = ...`
  inside `main()` makes `stamp` local to `main()` for the *whole* function, so
  the earlier `stamp(a)` call raises `UnboundLocalError` — and only when that
  code path runs. Pyright caught it; `python -c "import build"` would not.
- **ffmpeg filter arguments need escaping.** A Windows path and the commas
  inside `force_style` both break the filter parser. Use a relative path
  with ffmpeg's working directory set to the build folder, and escape the
  commas as `\,`.
- **Do not use the `subtitles` filter at 1080p.** It converts the SRT to
  ASS with the ASS default `PlayRes` of 384x288, and libass then scales
  the whole script by the frame ratio - 5x at 1080p. The captions come out
  enormous, wrap into a dozen lines and spill off the top of the frame,
  while the SRT itself looks perfectly fine. `build.py` writes the ASS
  itself with `PlayResX`/`PlayResY` set to the real frame size and
  `WrapStyle: 2`, so the scale is 1 and the line breaks are the ones the
  builder chose. The `ass` filter is then used instead of `subtitles`.
- **`-ss` before `-i` resets timestamps.** The subtitle filter then looks
  for cues at t=0. Put `-ss` after `-i`.
- **libass needs the font.** Point `fontsdir` at a directory holding the
  `.ttf` files; a Windows font path inside a filter argument does not
  resolve.
- **`volumedetect` reports at INFO level.** With `-v error` the capture
  comes back empty and the audio checks silently never run. Verify that a
  level was actually measured rather than assuming the check executed.

## Accuracy

The narration describes only behaviour the implementation actually has:
scoped, expiring, revocable, spend-capped permits; Ed25519 receipts in a
hash-linked chain; declared-versus-observed price reconciliation with no
money movement; buyer-side and node-side modes; and local redaction
disclosure, which is explicitly not zero-knowledge. Scene 09 states the
limits outright, including that the witness role is a self-declaration.
