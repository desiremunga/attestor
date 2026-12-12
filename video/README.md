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

## Things that will bite you

- **`always_redraw` plus `FadeOut` is a trap.** Manim re-adds the redrawn
  mobject every frame, so fading one out grows the scene list without
  bound. Use discrete elements instead of a live counter.
- **Scene contents are not all `VMobject`.** Manim keeps empty `Mobject`
  placeholders in `self.mobjects`; grouping the list straight into a
  `VGroup` raises a `TypeError`.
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
