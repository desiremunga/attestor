# Attestor explainer video

A three-minute animated explainer of what Attestor is and what it does. Built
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

Scene 10 goes further: its beats are anchored to *word* timings, so each
list item appears as the narration reaches it rather than all six landing
in the first two seconds of a nineteen-second scene. `narration/word_times.py`
captures those timings (see below), and `TimedScene.say("receipts")` returns
the moment that word is spoken.

`build.py` stitches the ten rendered scenes together, mixes the narration
onto the video timeline, and burns the subtitles in.

`verify.py` checks the result without needing to watch it: duration
against the three-minute target, ink bleeding off the frame edge, blank
frames, subtitle cue integrity, and audio levels.

## Running it

```bash
# The venv lives OUTSIDE the repository, one level above it (these
# commands run from this directory, so that is two levels up). A venv
# inside the working tree is thousands of untracked files that a blanket
# `git add -A` will sweep into the history.
#
# Set ATTESTOR_VIDEO_VENV to use an environment you already have.
VENV="${ATTESTOR_VIDEO_VENV:-../../attestor-video-venv}"
python -m venv "$VENV"
"$VENV/Scripts/pip" install manim edge-tts pillow numpy
"$VENV/Scripts/python" narration/generate.py
"$VENV/Scripts/python" narration/word_times.py 10_close
"$VENV/Scripts/python" -m manim -r 1920,1080 --fps 30 --media_dir ./media script.py \
    S01 S02 S03 S04 S05 S06 S07 S08 S09 S10
"$VENV/Scripts/python" build.py 1080p30
"$VENV/Scripts/python" verify.py
```

`build.py` writes `final.mp4` to the `video/` directory.

### The closing credit

The film ends on the written credit `By Desire Munga`, and the name is
spoken as well as shown. `_credit_check.py` proves the credit is on screen
in the *delivered* video rather than merely present in the source: it
extracts the closing frames, correlates the glyph pixels against a
reference render of that exact string, and checks the result against a
control (the previous build, which had no credit) to prove the
measurement is reading the text rather than the H.264 compression.

The control is not optional: without it the correlation is not
validated, so the check reports FAIL rather than PASS. It is expected
in `../../attestor-video-control/production-final-backup.mp4`; point
`ATTESTOR_VIDEO_CONTROL` somewhere else to use a different one. The same
rule applies to `_badge_check.py` and `_row_check.py`, which prove the
on-screen counts by the same method.

### The pixel proofs fail closed

`_badge_check.py`, `_row_check.py` and `_credit_check.py` prove that a
specific string is on screen in the delivered video. They share the
machinery in `_pixels.py`, and every one of them refuses to report a
match it cannot back up:

- **The region is derived, not measured.** The two candidate strings
  differ only in their digits, so the DIFFERENCE of the two reference
  renders is the digits. Nothing measures a pixel constant off one
  frame, and a layout that moves cannot leave the check reading a
  region that is no longer there.
- **A match needs an absolute floor as well as a margin.** The control
  that really does carry its wording correlates above 0.99 against the
  reference. A margin between two near-zero scores separates nothing,
  so a match requires the best candidate AND a score above 0.80 AND a
  clear margin over the runner-up.
- **The frame is searched for.** The proof scans the last minute of the
  video for the frame that carries the text instead of assuming a
  timestamp, so a re-timed scene cannot make the check read the wrong
  second.
- **A crop that cannot be measured is a failure.** The frame is
  converted to grayscale BEFORE the crop, because a crop of an odd
  width taken straight from a chroma-subsampled source comes back one
  pixel narrower than it was asked for. A size that does not match what
  was requested raises, instead of being absorbed into a check that
  reports "could not be measured" for a reason nobody can see.

### Word timings are captured separately from the narration

The burned-in subtitles are sentence-level, which is too coarse to time a
visual: a closing credit has to appear while the name is being spoken,
and a sentence cue only says when the sentence starts. `word_times.py`
asks the same TTS service for `WordBoundary` events instead of
`SentenceBoundary` events, so it is a second request for the same text and
the two could in principle disagree. They are checked against each other -
the first word of every SRT sentence must land on that cue's start time -
so a non-deterministic service fails loudly instead of anchoring the
visuals to the wrong moments.

Each entry also records the SHA-256 of the narration it was captured from.
A re-worded scene would otherwise keep its old timings and the visuals
would drift onto the wrong words, silently: the timings still parse, the
scene still renders, the verifier still passes. `script.py` compares the
hashes at import time and refuses to render a stale entry.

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
narration and sources reproduced the output byte-for-byte, with identical
verifier metrics — same ink coverage, same subtitle coverage, same audio
levels. A changed deliverable means a changed input.

Re-verified, rather than assumed: a fresh `build.py 1080p30` over the
renders and narration in the tree as it stands produced the file
byte-for-byte — 8,568,664 bytes, md5
`393109fc1385da2aaf1654589ae48592`, the same md5 as the delivered one.

That last sentence is load-bearing, and it is why the byte count and the
hash quoted below are tied to the build they were measured on. The current
build is **1920x1080, 30 fps, 179.87 s, 8,568,664 bytes, md5
`393109fc1385da2aaf1654589ae48592`**. It is published as a release
asset — `attestor-what-is-attestor-1080p30.mp4` at
[releases/tag/v0.1.0](https://github.com/desiremunga/attestor/releases/tag/v0.1.0).
Re-wording the narration and
re-capturing the word timings changes the deliverable, so those numbers
identify *this* build and must be re-stated when the copy is edited.
Quoting one hash as the deliverable's identity for ever is a claim that
stops being true the moment the copy changes — which is the normal way
this video gets updated.

### The old hash cannot come back

An earlier revision of this file quoted a different deliverable identity:
**8,399,980 bytes, md5 `85d740e89c34a466d01425275c963e85`**. That build still
exists and its bytes are intact, but it is not this product. Measured with
the same fail-closed pixel method the proofs in this folder use:

| | old build (`85d740e8…`) | current build (`393109fc…`) |
|---|---|---|
| badge | **205** automated checks — 0.9991 | **412** automated checks — 0.9986 |
| same badge, other reading | 412 scores 0.0947 | 205 scores 0.0959 |
| item row | **16** agent tools — 0.9996 | **19** agent tools — 0.9993 |
| same row, other reading | 19 scores 0.7157 | 16 scores 0.7147 |
| closing credit | absent — control scores −0.0500 | **By Desire Munga** — 0.9994 |

A render is a function of its inputs, and those inputs changed: the badge
counts, the tool count and the closing credit. Reproducing the old bytes
would mean reproducing that film — the counts would have to go back to 205
and 16, and the credit would have to come off the end. The two are mutually
exclusive, so the product wins: the badge says 412, the row says 19, and
the film ends with the credit.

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

Verified by killing a build mid-encode (partial 4.7 MB written): the
partial landed in `_build/final.tmp.mp4` and `final.mp4` kept its md5
`393109fc1385da2aaf1654589ae48592` and its full 8,568,664 bytes — the hash
and size of the build that experiment ran against, not of every later
build.

The tmp file lives under `_build/`, which is already gitignored.

## Things that will bite you

- **A stale Manim cache can shorten a scene.** Manim caches rendered
  animations as partial movie files, keyed by a hash of the animation.
  Change anything the hash does not cover - the *timing* of a wait, for
  instance - and the cached segment is reused anyway, so the scene comes
  out shorter than the code asked for. The symptom is a build that
  refuses to run:

  ```
    - S10.mp4: 19.17s is shorter than the 19.29s its narration needs
  ```

  which is `build.py` doing its job, but the underlying fix is to clear
  the cache for the affected scene and re-render it:

  ```bash
  rm -rf media/videos/script/1080p30/partial_movie_files/S10
  python -m manim -r 1920,1080 --fps 30 --media_dir ./media script.py S10
  ```

  A scene that re-renders to a *different* length than it did before is
  the cache, not the code.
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
