# Attestor explainer - second cut: the problem with AI agent transactions

A 3 minute 55 second animated explainer that answers the question a
client asks first: **what is broken about AI agent transactions today,
and what does Attestor do about it?**

It is a different film from `../video/`. That one answers "what is
Attestor?". This one leads with the problem and then shows the solution,
so the first six scenes are the problem and the last seven are the
control, the evidence, and the honest limits.

```
final.mp4            the deliverable (1920x1080, burned-in subtitles)
```

`build.py` stamps the quality it built into `final.mp4.quality`. If
`final.mp4` already exists and was built at a different quality, the build
goes to `final-<quality>.mp4` instead and says so, so a draft can never
overwrite the production deliverable.

The closing scene ends on a written credit: **By Desire Munga**.

### The deliverable's identity

The current deliverable is **1920x1080, 30 fps, 235.10 s, 11,414,919
bytes, md5 `79229319d49e917354aecaea43eb74cb`**.

It is published as a release asset —
`attestor-the-problem-and-the-answer-1080p30.mp4` at
[releases/tag/v0.1.0](https://github.com/desiremunga/attestor/releases/tag/v0.1.0).

That number is reproducible, not incidental: rebuilding from the same
scene renders, narration and sources reproduces the file byte-for-byte,
with identical verifier metrics — same ink coverage, same subtitle
coverage, same audio levels. A changed deliverable means a changed input,
so the hash has to be re-stated whenever the copy is edited.

This cut has shipped more than one build, and the earlier ones said
**308** automated checks and **17** agent tools — the numbers the product
had before the counts grew. The badge proof measures each build against
the current wording and the older wording, so a stale build cannot pass
as the current one. The spoken line in scene 07 had drifted too: it said
"four hundred and eleven automated checks" while the badge beside it read
412. It now says four hundred and twelve.

The badge proof derives its pixel region **per layout**. The row of
badges moves when the badge strings change width — the middle badge grew
from "9 read / 8 keyed" to "10 read / 9 keyed" and the third pill shifted
about eight pixels — so a region measured against one layout lands beside
the digits of the other and measures the gap instead of the text. The
proof also checks the control's badge row against the reference layout
before it believes a score.

## How it is built

Same pipeline as `../video/`, unchanged in shape:

1. `narration/narration_copy.py` holds the copy, one entry per scene.
2. `narration/generate.py` turns it into one MP3 and one SRT per scene
   using Edge TTS, and writes the measured durations to
   `audio/durations.json`.
3. `script.py` renders the visuals. Each scene reads its own measured
   duration and pads itself to that length, so the words and the
   animations are locked together rather than aligned by hand.
4. `build.py` stitches the thirteen rendered scenes, mixes the narration
   onto the video timeline and burns the subtitles in.
5. `verify.py` checks the result without needing to watch it.
6. `_credit_probe.py` proves the closing credit is actually on screen in
   the delivered file.
7. `_badge_check.py` proves the badge row on screen reads 412 automated
   checks, and not one of the older numbers this cut has shipped.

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
"$VENV/Scripts/python" -m manim -r 1920,1080 --fps 30 --media_dir ./media script.py \
    S01 S02 S03 S04 S05 S06 S07 S08 S09 S10 S11 S12 S13
"$VENV/Scripts/python" build.py 1080p30
"$VENV/Scripts/python" verify.py final.mp4
"$VENV/Scripts/python" _credit_probe.py
"$VENV/Scripts/python" _badge_check.py
```

## Scene map

| Scene | Subject |
|-------|---------|
| 01 | Agents now transact on their own, and almost none of it is provable |
| 02 | The credential: one key, no cap, no scope, no expiry, no revocation |
| 03 | The receipt is an invoice, not evidence |
| 04 | x402, AP2 and MCP bind the payment; none of them binds the delivery |
| 05 | Tracing logs live in the vendor's store, not yours |
| 06 | DORA, GDPR 22, HIPAA and the OMB memoranda are already in force |
| 07 | Attestor inverts the model: two witnesses, two keys, no central box |
| 08 | Control at the access point: scoped, expiring, revocable, spend-capped permits |
| 09 | Ed25519 receipts in a hash-linked chain with an anchored head |
| 10 | Price reconciliation, and no money movement |
| 11 | What exists today: 19 agent tools, 412 automated checks |
| 12 | Three claims we will not make |
| 13 | Close, and the credit |

## Accuracy

Every number was checked against the repo on 2026-12-14:

- **19 MCP tools**, ten read-only and nine requiring a key. The set is
  asserted by `addon/mcp/setup.js` and `tests/mcp-e2e.mjs`.
- **412 automated checks** across eight suites: 159 integration and
  security, 69 MCP end-to-end, 63 API hardening, 68 evidence class,
  13 takeover guard, 14 route sweep, 12 node-URL, 14 spend-cap.
- x402 signs a receipt on every 200, but that receipt carries no amount
  and no hash of the delivered content (`docs/MARKET-LANDSCAPE.md` 1.1).
- AP2 evidences authorised intent and the transaction, not delivery
  (`docs/MARKET-LANDSCAPE.md` 1.2).
- The MCP 2026-07-28 specification has no payment, budget, settlement or
  reconciliation semantics (`docs/MARKET-LANDSCAPE.md` 1.5).
- DORA has been binding since 17 January 2025 and has no AI carve-out
  (`docs/BUSINESS-BRIEF.md` 8.1).

Three claims are deliberately **not** made anywhere in the film:

- that the signed witness role proves node identity - it proves the
  declaration;
- that Phase 1 disclosure is zero-knowledge - it reports `zk: false`;
- that Attestor makes you compliant - it produces the evidence.

## Things that will bite you

These are inherited from `../video/README.md` and all of them bit during
this build:

- **`FadeIn(tuple)` raises `TypeError: Animation only works on Mobjects`.**
  Wrap the tuple in a `VGroup` first.
- **A scene can render a fraction of a frame short.** Manim quantises
  waits to whole frames, so a wait landing exactly on the target can
  come up short and fail the builder's duration floor. `script.py` waits
  `PAD_EPSILON` past the target; the surplus is silent tail.
- **Do not use the `subtitles` filter at 1080p.** It converts the SRT to
  ASS with the ASS default `PlayRes` of 384x288 and libass then scales
  the script by 5x. `build.py` writes the ASS itself with the real
  `PlayResX`/`PlayResY`.
- **`volumedetect` reports at INFO level.** With `-v error` the capture
  comes back empty and the audio checks silently never run.
- **A difference-from-background test cannot separate text from the
  backdrop grid.** The grid differs from the background by more than a
  useful threshold, so `_credit_probe.py` discriminates on brightness
  instead.
- **The badge row MOVES when the badge strings change.** The three pills
  are laid out with Manim's RIGHT arrangement, so the third one lands
  wherever the widths of the first two put it. When the middle badge
  changed from "9 read / 8 keyed" to "10 read / 9 keyed" the row grew
  and the third pill shifted about eight pixels. A pixel region measured
  against the old layout lands BESIDE the new digits, not on them, and
  the correlation measures the gap instead of the text. `_badge_check.py`
  derives a region per layout and checks the control's badge row against
  the reference before it believes a score.

## Verification

The delivered file was checked by:

- `verify.py` - all checks pass at 1920x1080: duration 235.1s against a
  236s target, no ink touching the frame edge, no blank frames, 53
  subtitle cues all inside the video, audio mean -25.7 dB and max
  -6.4 dB, ASS playres matching the frame.
- `_credit_probe.py` - the closing credit measures 699px wide against a
  700px expectation, centred at x=959.5, at y=648. It is on screen.
- `_badge_check.py` - the badge row correlates 0.9995 with a rendered
  reference of "412 automated checks" and 0.4508 with a rendered
  reference of "336 automated checks". The control - the previous build
  of this cut, which says 308 - correlates 0.9989 with its own wording
  and 0.4802 with the current one, so the measurement is reading the
  text and not the compression.
- `node tests/run.mjs` and the seven sibling suites - 412 passed, 0 failed.
