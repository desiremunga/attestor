"""
Attestor - a three-minute explainer.

Ten scenes. The narration (video/audio/<scene>.mp3) was generated first and
its measured durations are loaded from durations.json, so each scene is
padded to exactly the length of its own narration. The visuals and the words
are therefore locked together rather than approximately aligned.

No LaTeX is used anywhere: MathTex would need a TeX install, and this
explainer has no equations. Everything is Text in Consolas, which Manim's
Pango renderer handles cleanly, with a per-scene headline doing the work
that a formula would otherwise do.

Render:
  python -m manim -qh --fps 30 script.py S01 S02 S03 S04 S05 S06 S07 S08 S09 S10
"""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from manim import *
from manim import config as manim_config

# --------------------------------------------------------------------------
# Palette. A restrained dark scheme: this is an infrastructure product, and
# the colour carries meaning rather than decoration.
# --------------------------------------------------------------------------
BG = "#0B0E14"
SURFACE = "#161C26"
SURFACE_2 = "#1E2634"
BORDER = "#2C3746"
TEXT = "#E6EDF3"
MUTED = "#8494A6"

BUYER = "#4CC9F0"   # the buyer's side
NODE = "#7BD88F"    # the provider's side
ACCENT = "#F2C14E"  # control, warnings, emphasis
DANGER = "#F2726F"  # unbounded, unsigned, refused

MONO = "Consolas"

VIDEO = Path(__file__).resolve().parent
DURATIONS = json.loads((VIDEO / "audio" / "durations.json").read_text())

# Word-level timings, where they have been captured. A scene's beats are
# anchored to the moment the word is spoken, so a visual cannot drift
# away from the voice that introduces it. See narration/word_times.py.
#
# Each entry records the hash of the narration text it was captured
# from. A re-worded scene keeps its old timings otherwise, and the
# visuals would then be anchored to the wrong moments - silently, because
# the timings still parse and still look plausible. The hash turns that
# into a loud failure at render time.
_WORDS_PATH = VIDEO / "audio" / "words.json"
WORDS = json.loads(_WORDS_PATH.read_text()) if _WORDS_PATH.exists() else {}


def _check_word_timings_are_current():
    """Refuse to render with word timings captured from older narration.

    The timings anchor a visual to the moment a word is spoken. If the
    narration was edited after they were captured, the anchor points at
    the wrong moment and the video is wrong in a way nothing else
    catches: the timings parse, the scene renders, the verifier passes,
    and the picture and the voice simply do not match.

    The hash stored alongside each entry is the fingerprint of the text
    those timings came from, so the comparison is exact.
    """
    if not WORDS:
        return
    sys.path.insert(0, str(VIDEO / "narration"))
    from narration_copy import SCENES

    for scene in SCENES:
        entry = WORDS.get(scene["id"])
        if not entry:
            continue
        expected = hashlib.sha256(scene["text"].encode("utf-8")).hexdigest()
        if entry.get("sha256") != expected:
            raise SystemExit(
                f"[{scene['id']}] the word timings were captured from an "
                f"older version of this scene's narration. Re-run: "
                f"python narration/word_times.py {scene['id']}")


_check_word_timings_are_current()

# Every scene runs its narration plus a short lead-in and tail, so the
# narration never starts on the same frame as a hard cut.
LEAD = 0.20
TAIL = 0.25

# The camera is pulled back slightly so the bottom of the frame is left
# empty for burned-in subtitles. Scaling the frame (rather than moving
# elements) keeps the band identical in every scene and cannot be broken
# by a later layout change. World y = -3.45 is the floor for content.
CAMERA_SCALE = 1.13
CONTENT_FLOOR = -3.45

# The visible half-extents after the pull-back. These are axis-specific:
# a 16:9 frame is 14.22 wide by 8.00 tall, so a single square limit for
# both axes is wrong by a factor of 1.78 horizontally.
HALF_W = manim_config.frame_width * CAMERA_SCALE / 2
HALF_H = manim_config.frame_height * CAMERA_SCALE / 2


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------
def txt(s, size=24, color=TEXT, weight=NORMAL):
    return Text(s, font=MONO, font_size=size, color=color, weight=weight)


def panel(w, h, fill=SURFACE, stroke=BORDER, sw=2, radius=0.16):
    return RoundedRectangle(
        corner_radius=radius, width=w, height=h,
        stroke_color=stroke, stroke_width=sw,
        fill_color=fill, fill_opacity=1.0,
    )


def chip(s, color, size=19, pad=0.42):
    t = txt(s, size, color)
    bg = RoundedRectangle(
        corner_radius=0.26, width=t.width + pad, height=0.50,
        stroke_color=color, stroke_width=1.5,
        fill_color=color, fill_opacity=0.10,
    )
    return VGroup(bg, t.move_to(bg.get_center()))


def tag(s, color=MUTED, size=17):
    """A small uppercase label used above panels."""
    return txt(s.upper(), size, color)


def key_glyph(color, scale=1.0):
    """A simple key: ring, shaft, two teeth."""
    ring = Circle(radius=0.20, stroke_color=color, stroke_width=4,
                  fill_color=BG, fill_opacity=1).shift(LEFT * 0.26)
    shaft = Line(ring.get_right(), ring.get_right() + RIGHT * 0.62,
                 stroke_color=color, stroke_width=4)
    t1 = Line(shaft.get_end() + DOWN * 0.13, shaft.get_end() + DOWN * 0.13 + DOWN * 0.0,
              stroke_color=color, stroke_width=4)
    teeth = VGroup(
        Line(shaft.get_end() + RIGHT * 0.14, shaft.get_end() + RIGHT * 0.14 + DOWN * 0.17,
             stroke_color=color, stroke_width=4),
        Line(shaft.get_end() + RIGHT * 0.32, shaft.get_end() + RIGHT * 0.32 + DOWN * 0.17,
             stroke_color=color, stroke_width=4),
    )
    return VGroup(ring, shaft, teeth).scale(scale)


def check_mark(color, size=0.26):
    a = Line(LEFT * size, DOWN * size * 0.85, stroke_color=color, stroke_width=5)
    b = Line(DOWN * size * 0.85, RIGHT * size * 1.15, stroke_color=color, stroke_width=5)
    return VGroup(a, b)


def arrow_between(a, b, color=MUTED, sw=2.5, buff=0.12):
    return Arrow(a.get_edge_center(b) if hasattr(a, "get_edge_center") else a,
                 b.get_edge_center(a) if hasattr(b, "get_edge_center") else b,
                 buff=buff, stroke_width=sw, color=color,
                 max_stroke_width_to_length_ratio=99, tip_length=0.22)


def heading(s, color=TEXT, size=42, y=3.35):
    return txt(s, size, color, BOLD).move_to(UP * y)


class TimedScene(Scene):
    """Base class: sets the background and pads the scene to its narration."""

    SCENE_ID = None

    # Scenes that animate their own backdrop turn this off. Every other
    # scene gets the grid immediately, because a scene that begins on an
    # empty frame reads as a black flash at the cut.
    PERSISTENT_BACKDROP = True

    def construct(self):
        self.camera.background_color = BG
        # Pull the camera back so the bottom of the frame stays empty for
        # the burned-in subtitles. Camera.frame_width/frame_height are plain
        # instance attributes in Manim CE 0.22; scaling both keeps the
        # aspect ratio, so there is no letterboxing.
        self.camera.frame_width *= CAMERA_SCALE
        self.camera.frame_height *= CAMERA_SCALE
        if self.PERSISTENT_BACKDROP:
            self.add(self.backdrop())
        self.build()
        self.pad()

    @staticmethod
    def backdrop():
        """A faint grid, so the frame reads as a technical surface.

        Present from the first frame of every scene. It is the one thing
        guaranteed to be on screen, which is what stops a scene opening on
        a black flash.

        The opacity is not a free parameter: at 0.22 a 1px stroke composites
        to roughly 11/255 above the background, which is invisible on a
        projector and registers as an empty frame to the verifier. 0.55
        lands around 30/255 - recessive, but actually present.

        The half-height is 4.25, not 4.4: the camera's half-height is 4.52
        after the pull-back, so a grid reaching 4.4 leaves its line ends
        inside the frame's 8px border band and trips the edge-bleed check.
        """
        grid = VGroup(*[
            Line(LEFT * 7.6 + RIGHT * i * 1.52 + UP * 4.25,
                 LEFT * 7.6 + RIGHT * i * 1.52 - UP * 4.25,
                 stroke_color=BORDER, stroke_width=1.5, stroke_opacity=0.55)
            for i in range(11)
        ])
        grid.set_name("deco-grid")
        return grid

    def build(self):
        raise NotImplementedError

    def target(self):
        return DURATIONS[self.SCENE_ID] + LEAD + TAIL

    def wait_until(self, t: float):
        """Hold the frame until scene-local time `t`.

        A scene's narration runs for its whole length, but a scene's
        animations do not have to fill it. When the visuals finish early
        the remainder is silence, and a closing line that appears while
        something else is still being said reads as a mistake. Anchoring
        the late beats to the moment their words are spoken keeps the
        picture and the voice together.
        """
        remaining = t - self.time
        if remaining > 0:
            self.wait(remaining)

    def say(self, word: str) -> float:
        """The scene-local time at which `word` is spoken.

        Anchors a visual to the voice that introduces it. The word
        timings are relative to the narration track, and the narration
        starts LEAD seconds into the scene, so the scene-local time is
        the word offset plus that lead-in.
        """
        entry = WORDS.get(self.SCENE_ID)
        if not entry:
            raise SystemExit(
                f"[{self.SCENE_ID}] no captured word timings. Run: "
                f"python narration/word_times.py {self.SCENE_ID}")
        words = entry["words"]
        if word not in words:
            raise SystemExit(
                f"[{self.SCENE_ID}] no captured timing for {word!r}. Run: "
                f"python narration/word_times.py {self.SCENE_ID}")
        return words[word] + LEAD

    def pad(self):
        remaining = self.target() - self.time
        if remaining > 0:
            self.wait(remaining)

    # -- layout guard ----------------------------------------------------
    # Frames cannot be eyeballed here, so every scene checks its own
    # geometry: no element may leave the frame, at any point in the
    # animation. A print is enough - the renderer log is the report.
    def play(self, *args, **kwargs):
        super().play(*args, **kwargs)
        self.check_bounds()

    def check_bounds(self):
        """Nothing may enter the subtitle band or leave the frame.

        The bbox is computed from raw points, not `get_bound_box()`: in
        Manim CE 0.22 that call raises AttributeError on a Text, so a
        guard built on it silently skipped every text element and reported
        nothing at all.
        """
        for m in self.mobjects:
            if str(getattr(m, "name", "")).startswith("deco"):
                continue
            pts = self._points(m)
            if pts is None:
                continue
            left, right = pts[:, 0].min(), pts[:, 0].max()
            bottom, top = pts[:, 1].min(), pts[:, 1].max()
            if (bottom < CONTENT_FLOOR or top > HALF_H - 0.05
                    or left < -HALF_W + 0.05 or right > HALF_W - 0.05):
                print(f"[BOUNDS {self.SCENE_ID}] {type(m).__name__} "
                      f"x[{left:.2f},{right:.2f}] y[{bottom:.2f},{top:.2f}] "
                      f"| frame x+-{HALF_W:.2f} y+-{HALF_H:.2f} "
                      f"floor={CONTENT_FLOOR}")

    @staticmethod
    def _points(m):
        """Tight bbox of a mobject family as an (N, 3) array, or None."""
        chunks = []
        try:
            members = m.family_members_with_points()
        except Exception:
            return None
        for sub in members:
            try:
                p = sub.get_points()
            except Exception:
                continue
            if len(p):
                chunks.append(p)
        if not chunks:
            return None
        return np.vstack(chunks)


# --------------------------------------------------------------------------
# 01 - Title
# --------------------------------------------------------------------------
class S01(TimedScene):
    SCENE_ID = "01_title"

    # The title scene animates its own grid in, so it opts out of the
    # persistent backdrop.
    PERSISTENT_BACKDROP = False

    def build(self):
        # A faint grid, so the frame reads as a technical surface rather than
        # an empty slide. Same definition as the persistent backdrop, so the
        # title and the body scenes share one visual language.
        grid = self.backdrop()
        self.play(FadeIn(grid, run_time=1.2), run_time=1.2)
        self.wait(0.25)

        word = txt("ATTESTOR", 84, TEXT, BOLD).move_to(UP * 0.85)
        rule = Line(LEFT * 2.6, RIGHT * 2.6, stroke_color=BUYER, stroke_width=4)
        rule.next_to(word, DOWN, buff=0.35)

        self.play(Write(word), run_time=1.6)
        self.play(Create(rule), run_time=0.5)
        self.wait(0.45)

        sub = txt("Evidence and control for AI agents that buy services",
                  27, MUTED).next_to(rule, DOWN, buff=0.45)
        self.play(FadeIn(sub, shift=UP * 0.15), run_time=0.9)
        self.wait(0.6)

        chips = VGroup(
            chip("PERMITS", ACCENT),
            chip("RECEIPTS", BUYER),
            chip("RECONCILIATION", NODE),
        ).arrange(RIGHT, buff=0.42).next_to(sub, DOWN, buff=0.75)
        for c in chips:
            self.play(FadeIn(c, scale=0.88), run_time=0.32)
            self.wait(0.12)
        self.wait(0.9)


# --------------------------------------------------------------------------
# 02 - Unbounded authority
# --------------------------------------------------------------------------
class S02(TimedScene):
    SCENE_ID = "02_unbounded_authority"

    def build(self):
        agent = VGroup(
            panel(2.5, 1.15),
            txt("AGENT", 25, TEXT, BOLD).move_to(UP * 0.14),
            txt("autonomous", 16, MUTED).move_to(DOWN * 0.24),
        ).move_to(LEFT * 5.0 + UP * 1.5)

        service = VGroup(
            panel(2.7, 1.15, stroke=DANGER),
            txt("AI SERVICE", 24, TEXT, BOLD).move_to(UP * 0.14),
            txt("paid, per outcome", 16, MUTED).move_to(DOWN * 0.24),
        ).move_to(RIGHT * 5.0 + UP * 1.5)

        self.play(FadeIn(agent, shift=RIGHT * 0.3), run_time=0.5)
        self.play(FadeIn(service, shift=LEFT * 0.3), run_time=0.5)

        cred = Line(agent.get_right(), service.get_left(), stroke_color=DANGER, stroke_width=6)
        cred_label = txt("one god-token", 22, DANGER).next_to(cred, UP, buff=0.30)

        self.play(Create(cred), run_time=0.8)
        self.play(FadeIn(cred_label), run_time=0.4)
        self.wait(0.7)

        # Spend runs away. Three discrete amounts rather than a live counter:
        # a number that ticks up is harder to read, and redrawing it every
        # frame is both slower and visually noisier.
        amounts = VGroup(
            chip("GBP 4.20", DANGER),
            chip("GBP 38.60", DANGER),
            chip("GBP 412.80", DANGER),
        ).arrange(RIGHT, buff=0.34).move_to(DOWN * 2.05)

        drops = VGroup()
        for i in range(5):
            d = Circle(radius=0.10, stroke_width=0, fill_color=DANGER, fill_opacity=0.85)
            d.move_to(cred.point_from_proportion(0.62 + i * 0.07) + DOWN * 0.55)
            drops.add(d)

        self.play(FadeIn(drops, lag_ratio=0.12), run_time=0.5)
        for a in amounts:
            self.play(FadeIn(a, scale=0.85), run_time=0.30)
            self.wait(0.45)
        self.wait(0.5)

        # From unbounded to bounded.
        permit = VGroup(
            panel(6.0, 2.55, stroke=ACCENT, fill=SURFACE_2),
            tag("permit", ACCENT).move_to(UP * 0.92),
            txt("scope     predict, summarise, translate", 21, TEXT).move_to(UP * 0.42),
            txt("cap       GBP 2.00", 21, TEXT).move_to(UP * 0.06),
            txt("expires   30 minutes", 21, TEXT).move_to(DOWN * 0.30),
            txt("revocable yes", 21, TEXT).move_to(DOWN * 0.66),
        ).move_to(ORIGIN + DOWN * 0.55)

        self.play(FadeOut(cred), FadeOut(cred_label), FadeOut(drops),
                  FadeOut(amounts), run_time=0.5)
        self.play(FadeIn(permit, scale=0.92), run_time=0.8)
        self.wait(0.4)

        bounded = txt("bounded authority", 26, ACCENT, BOLD).move_to(UP * 3.0)
        self.play(FadeIn(bounded), run_time=0.6)
        self.wait(1.4)


# --------------------------------------------------------------------------
# 03 - The invoice is not evidence
# --------------------------------------------------------------------------
class S03(TimedScene):
    SCENE_ID = "03_invoice_not_evidence"

    def build(self):
        slip = VGroup(
            panel(5.1, 3.5, fill="#E8E3D8", stroke="#B9B2A2", sw=1.5, radius=0.08),
            txt("AI SERVICE", 20, "#2A2A28", BOLD).shift(UP * 1.28),
            Line(LEFT * 2.2, RIGHT * 2.2, stroke_color="#B9B2A2", stroke_width=2)
            .shift(UP * 1.02),
            txt("outcome      1", 20, "#2A2A28").shift(UP * 0.62),
            txt("charged      8 credits", 20, "#2A2A28").shift(UP * 0.22),
            txt("output       [attached]", 20, "#2A2A28").shift(DOWN * 0.18),
            DashedLine(LEFT * 1.5, RIGHT * 1.5, stroke_color="#9A9384",
                       stroke_width=2, dash_length=0.14).shift(DOWN * 0.72),
            txt("signature", 16, "#9A9384").shift(DOWN * 0.98),
        ).move_to(LEFT * 1.7 + UP * 0.25)

        self.play(FadeIn(slip, shift=UP * 0.2), run_time=0.9)
        self.wait(1.0)

        # The signature line is empty - and stays empty.
        empty = txt("...no signature", 19, "#9A9384").next_to(slip, DOWN, buff=0.30)
        self.play(FadeIn(empty), run_time=0.5)
        self.wait(1.1)

        stamp = VGroup(
            Rectangle(width=2.45, height=0.78, stroke_color=DANGER, stroke_width=4,
                      fill_color=BG, fill_opacity=0).set_opacity(0.9),
            txt("UNSIGNED", 27, DANGER, BOLD),
        ).move_to(slip.get_center() + RIGHT * 0.35 + DOWN * 0.05).rotate(-0.20)
        self.play(stamp.animate.scale(1.6).set_opacity(0), run_time=0.25)
        stamp.set_opacity(0.9).scale(1 / 1.6)
        self.play(FadeIn(stamp[0], scale=1.5), run_time=0.35)
        self.play(FadeIn(stamp[1]), run_time=0.3)
        self.wait(0.7)

        # A third party cannot check it.
        auditor = VGroup(
            Circle(radius=0.52, stroke_color=MUTED, stroke_width=3, fill_color=SURFACE,
                   fill_opacity=1),
            txt("?", 40, MUTED, BOLD),
        ).move_to(RIGHT * 4.3 + UP * 0.55)

        cross = VGroup(
            Line(LEFT * 0.24, RIGHT * 0.24, stroke_color=DANGER, stroke_width=5),
            Line(LEFT * 0.24, RIGHT * 0.24, stroke_color=DANGER, stroke_width=5).rotate(PI / 2),
        ).move_to(RIGHT * 4.3 + DOWN * 0.62)

        self.play(FadeIn(auditor), run_time=0.5)
        self.play(FadeIn(cross, scale=0.5), run_time=0.4)
        self.wait(0.5)

        ask = txt("a third party cannot check this", 21, DANGER).move_to(RIGHT * 4.3 + DOWN * 1.55)
        self.play(FadeIn(ask), run_time=0.5)
        self.wait(1.0)

        claim = txt("the invoice is not evidence", 30, TEXT, BOLD).move_to(DOWN * 3.25)
        self.play(FadeIn(claim, shift=UP * 0.15), run_time=0.7)
        self.wait(1.4)


# --------------------------------------------------------------------------
# 04 - The logs are not yours
# --------------------------------------------------------------------------
class S04(TimedScene):
    SCENE_ID = "04_logs_not_yours"

    def build(self):
        platform = VGroup(
            panel(5.6, 2.0, stroke=MUTED),
            tag("central party", DANGER).move_to(UP * 0.62),
            txt("TRACING PLATFORM", 24, TEXT, BOLD).move_to(UP * 0.14),
            txt("logs, traces, evals", 18, MUTED).move_to(DOWN * 0.34),
        ).move_to(UP * 1.55)

        self.play(FadeIn(platform), run_time=0.7)
        self.wait(0.4)

        # Logs stream in from both sides.
        strips = VGroup()
        for i in range(4):
            s = RoundedRectangle(corner_radius=0.05, width=1.45, height=0.26,
                                 stroke_width=0, fill_color=MUTED, fill_opacity=0.35)
            s.move_to(platform.get_left() + LEFT * 1.55 + UP * (0.45 - i * 0.3))
            strips.add(s)
        for i in range(4):
            s = RoundedRectangle(corner_radius=0.05, width=1.45, height=0.26,
                                 stroke_width=0, fill_color=MUTED, fill_opacity=0.35)
            s.move_to(platform.get_right() + RIGHT * 1.55 + UP * (0.45 - i * 0.3))
            strips.add(s)

        self.play(FadeIn(strips, lag_ratio=0.08), run_time=0.9)
        self.wait(0.6)

        buyer = VGroup(
            panel(2.7, 1.05),
            txt("BUYER", 23, BUYER, BOLD).move_to(UP * 0.13),
            txt("you", 17, MUTED).move_to(DOWN * 0.24),
        ).move_to(LEFT * 4.3 + DOWN * 1.95)

        reach = DashedLine(buyer.get_top(), platform.get_left() + DOWN * 0.55,
                           stroke_color=BUYER, stroke_width=2.5, dash_length=0.16)
        blocked = VGroup(
            Line(LEFT * 0.22, RIGHT * 0.22, stroke_color=DANGER, stroke_width=5),
            Line(LEFT * 0.22, RIGHT * 0.22, stroke_color=DANGER, stroke_width=5).rotate(PI / 2),
        ).move_to(reach.get_end())

        self.play(FadeIn(buyer, shift=UP * 0.2), run_time=0.6)
        self.play(Create(reach), run_time=0.7)
        self.play(FadeIn(blocked, scale=0.6), run_time=0.4)
        self.wait(0.5)

        note = txt("you do not hold this", 21, DANGER).next_to(reach, RIGHT, buff=0.35)
        self.play(FadeIn(note), run_time=0.5)
        self.wait(1.0)

        trust = txt("every answer today: trust the vendor", 28, MUTED, BOLD).move_to(DOWN * 3.2)
        self.play(FadeIn(trust), run_time=0.7)
        self.wait(1.4)


# --------------------------------------------------------------------------
# 05 - Two independent witnesses  (the reveal)
# --------------------------------------------------------------------------
class S05(TimedScene):
    SCENE_ID = "05_two_witnesses"

    def build(self):
        buyer = VGroup(
            panel(3.0, 1.05, stroke=BUYER),
            txt("BUYER", 25, BUYER, BOLD).move_to(UP * 0.13),
            txt("records what it received", 16, MUTED).move_to(DOWN * 0.25),
        ).move_to(LEFT * 4.3 + UP * 2.35)

        provider = VGroup(
            panel(3.0, 1.05, stroke=NODE),
            txt("PROVIDER", 25, NODE, BOLD).move_to(UP * 0.13),
            txt("records what it executed", 16, MUTED).move_to(DOWN * 0.25),
        ).move_to(RIGHT * 4.3 + UP * 2.35)

        self.play(FadeIn(buyer, shift=DOWN * 0.2), run_time=0.6)
        self.play(FadeIn(provider, shift=DOWN * 0.2), run_time=0.6)
        self.wait(0.5)

        kb = key_glyph(BUYER).move_to(LEFT * 4.3 + UP * 1.15)
        kn = key_glyph(NODE).move_to(RIGHT * 4.3 + UP * 1.15)
        self.play(FadeIn(kb), Create(kn), run_time=0.7)
        self.wait(0.3)

        kb_lbl = txt("their own key", 17, BUYER).next_to(kb, DOWN, buff=0.18)
        kn_lbl = txt("their own key", 17, NODE).next_to(kn, DOWN, buff=0.18)
        self.play(FadeIn(kb_lbl), FadeIn(kn_lbl), run_time=0.5)
        self.wait(0.8)

        rec_b = VGroup(
            panel(3.3, 1.05, fill=SURFACE_2, stroke=BUYER),
            tag("signed record", BUYER).move_to(UP * 0.24),
            txt("what I received", 19, TEXT).move_to(DOWN * 0.20),
        ).move_to(LEFT * 4.3 + UP * 0.0)

        rec_n = VGroup(
            panel(3.3, 1.05, fill=SURFACE_2, stroke=NODE),
            tag("signed record", NODE).move_to(UP * 0.24),
            txt("what I executed", 19, TEXT).move_to(DOWN * 0.20),
        ).move_to(RIGHT * 4.3 + UP * 0.0)

        self.play(FadeIn(rec_b, shift=UP * 0.2), run_time=0.7)
        self.play(FadeIn(rec_n, shift=UP * 0.2), run_time=0.7)
        self.wait(0.9)

        # The two records travel to a third party. No central box in between.
        third = VGroup(
            panel(5.4, 1.0, fill=SURFACE_2, stroke=ACCENT),
            txt("AUDITOR  /  REGULATOR  /  COUNTERPARTY", 19, ACCENT, BOLD),
        ).move_to(DOWN * 2.55)

        self.play(FadeIn(third), run_time=0.6)
        self.wait(0.4)

        a1 = Arrow(rec_b.get_bottom(), third.get_left() + LEFT * 1.1 + UP * 0.2,
                   buff=0.25, stroke_width=2.5, color=BUYER,
                   max_stroke_width_to_length_ratio=99, tip_length=0.2)
        a2 = Arrow(rec_n.get_bottom(), third.get_right() + RIGHT * 1.1 + UP * 0.2,
                   buff=0.25, stroke_width=2.5, color=NODE,
                   max_stroke_width_to_length_ratio=99, tip_length=0.2)

        self.play(GrowArrow(a1), run_time=0.6)
        self.play(GrowArrow(a2), run_time=0.6)
        self.wait(0.7)

        # Verified with a public key alone. The label sits under the record
        # and points inwards - parked outside the panel it ran past the
        # right edge of the frame.
        c1 = check_mark(BUYER).move_to(rec_b.get_bottom() + DOWN * 0.42 + RIGHT * 0.10)
        c2 = check_mark(NODE).move_to(rec_n.get_bottom() + DOWN * 0.42 + LEFT * 0.10)
        v1 = txt("Ed25519 verified", 16, BUYER).next_to(c1, RIGHT, buff=0.14)
        v2 = txt("Ed25519 verified", 16, NODE).next_to(c2, LEFT, buff=0.14)

        self.play(FadeIn(c1, scale=0.6), FadeIn(c2, scale=0.6), run_time=0.5)
        self.play(FadeIn(v1), FadeIn(v2), run_time=0.4)
        self.wait(0.9)

        pk = txt("public key alone - no cooperation from the other side",
                 22, TEXT).move_to(DOWN * 3.25)
        self.play(FadeIn(pk), run_time=0.7)
        self.wait(1.3)

        # Punchline. Manim keeps a few empty Mobject placeholders in the
        # scene list, so filter to real VMobjects before grouping them.
        solid = [m for m in self.mobjects if isinstance(m, VMobject)]
        self.play(FadeOut(VGroup(*solid)), run_time=0.6)
        slogan = VGroup(
            txt("Two records.", 46, TEXT, BOLD),
            txt("Two keys.", 46, TEXT, BOLD),
            txt("No central box.", 46, BUYER, BOLD),
        ).arrange(DOWN, buff=0.28).move_to(UP * 0.35)
        self.play(LaggedStart(*[Write(s) for s in slogan], lag_ratio=0.28), run_time=2.0)
        self.wait(1.5)


# --------------------------------------------------------------------------
# 06 - Three pillars
# --------------------------------------------------------------------------
class S06(TimedScene):
    SCENE_ID = "06_three_pillars"

    def build(self):
        head = heading("THREE PILLARS", TEXT, 40)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.5)

        # --- CONTROL -------------------------------------------------------
        c1 = VGroup(
            panel(3.85, 4.0),
            chip("CONTROL", ACCENT).move_to(UP * 1.48),
            panel(2.5, 1.45, fill=SURFACE_2, stroke=ACCENT, sw=1.5, radius=0.10)
            .move_to(UP * 0.42),
            txt("scope   3 scopes", 16, TEXT).move_to(UP * 0.72),
            txt("cap     GBP 2.00", 16, TEXT).move_to(UP * 0.42),
            txt("expiry  30 min", 16, TEXT).move_to(UP * 0.12),
            txt("revocable", 16, TEXT).move_to(DOWN * 0.52),
            txt("scoped, expiring, revocable,", 15, MUTED).move_to(DOWN * 0.92),
            txt("spend-capped, enforced", 15, MUTED).move_to(DOWN * 1.20),
            txt("at the access point", 15, MUTED).move_to(DOWN * 1.48),
        ).move_to(LEFT * 4.35 + DOWN * 0.15)

        self.play(FadeIn(c1), run_time=0.9)
        self.wait(0.9)

        # --- EVIDENCE ------------------------------------------------------
        c2 = VGroup(
            panel(3.85, 4.0),
            chip("EVIDENCE", BUYER).move_to(UP * 1.48),
            panel(2.5, 1.15, fill=SURFACE_2, stroke=BUYER, sw=1.5, radius=0.10)
            .move_to(UP * 0.52),
            txt("signed receipt", 17, TEXT).move_to(UP * 0.72),
            txt("Ed25519", 15, MUTED).move_to(UP * 0.34),
            txt("hash-linked chain", 15, MUTED).move_to(DOWN * 0.98),
        )
        blocks = VGroup()
        for i in range(3):
            b = Square(side_length=0.42, stroke_color=BUYER, stroke_width=2.5,
                       fill_color=BG, fill_opacity=1)
            b.move_to(LEFT * 0.68 + RIGHT * i * 0.68 + DOWN * 0.42)
            blocks.add(b)
        links = VGroup(*[
            Line(blocks[i].get_right(), blocks[i + 1].get_left(), stroke_color=BUYER, stroke_width=2)
            for i in range(2)
        ])
        c2.add(blocks, links)
        c2.move_to(RIGHT * 4.35 + DOWN * 0.15)

        self.play(FadeIn(c2), run_time=0.9)
        self.wait(0.9)

        # --- RECONCILIATION -------------------------------------------------
        c3 = VGroup(
            panel(3.85, 4.0),
            chip("RECONCILIATION", NODE).move_to(UP * 1.48),
            panel(2.5, 1.15, fill=SURFACE_2, stroke=NODE, sw=1.5, radius=0.10)
            .move_to(UP * 0.52),
            txt("declared   8 credits", 16, TEXT).move_to(UP * 0.74),
            txt("observed   8 credits", 16, TEXT).move_to(UP * 0.32),
            txt("price mismatch", 15, MUTED).move_to(DOWN * 0.98),
        )
        money = txt("no money moves", 16, DANGER).move_to(DOWN * 1.38)
        c3.add(money)
        c3.move_to(DOWN * 0.15)

        self.play(FadeIn(c3), run_time=0.9)
        self.wait(1.2)


# --------------------------------------------------------------------------
# 07 - One binary, two roles
# --------------------------------------------------------------------------
class S07(TimedScene):
    SCENE_ID = "07_two_roles"

    def build(self):
        one = VGroup(
            panel(3.6, 1.5, stroke=ACCENT),
            txt("ATTESTOR", 32, TEXT, BOLD).move_to(UP * 0.22),
            txt("one binary", 18, MUTED).move_to(DOWN * 0.32),
        ).move_to(UP * 1.75)

        self.play(FadeIn(one, scale=0.9), run_time=0.7)
        self.wait(0.7)

        left = VGroup(
            panel(4.6, 1.9, stroke=BUYER),
            txt("BUYER-SIDE CLIENT", 24, BUYER, BOLD).move_to(UP * 0.42),
            txt("records what it received", 18, TEXT).move_to(DOWN * 0.12),
            txt("evidence about a node", 16, MUTED).move_to(DOWN * 0.52),
        ).move_to(LEFT * 3.75 + DOWN * 0.15)

        right = VGroup(
            panel(4.6, 1.9, stroke=NODE),
            txt("NODE-SIDE WITNESS", 24, NODE, BOLD).move_to(UP * 0.42),
            txt("records what it executed", 18, TEXT).move_to(DOWN * 0.12),
            txt("the node testifying about itself", 16, MUTED).move_to(DOWN * 0.52),
        ).move_to(RIGHT * 3.75 + DOWN * 0.15)

        self.play(
            FadeOut(one),
            FadeIn(left, shift=RIGHT * 0.25),
            FadeIn(right, shift=LEFT * 0.25),
            run_time=1.0,
        )
        self.wait(1.0)

        # The role is stamped into the receipt itself.
        receipt = VGroup(
            panel(5.4, 1.55, fill=SURFACE_2, stroke=BORDER),
            tag("receipt", MUTED).move_to(UP * 0.58),
            txt("outcome 1     charged 8 credits", 19, TEXT).move_to(UP * 0.16),
            VGroup(
                RoundedRectangle(corner_radius=0.20, width=2.35, height=0.46,
                                 stroke_color=NODE, stroke_width=1.8,
                                 fill_color=NODE, fill_opacity=0.12),
                txt("witness : node", 18, NODE),
            ).move_to(DOWN * 0.42),
        ).move_to(DOWN * 2.05)

        self.play(FadeIn(receipt, shift=UP * 0.2), run_time=0.8)
        self.wait(0.4)

        signed = txt("signed  -  so you always know which statement you hold",
                     20, TEXT).next_to(receipt, DOWN, buff=0.28)
        self.play(FadeIn(signed), run_time=0.7)
        self.wait(1.6)


# --------------------------------------------------------------------------
# 08 - Never moves money
# --------------------------------------------------------------------------
class S08(TimedScene):
    SCENE_ID = "08_never_moves_money"

    def build(self):
        big = txt("NEVER MOVES MONEY", 46, ACCENT, BOLD).move_to(UP * 3.25)
        self.play(FadeIn(big), run_time=0.7)
        self.wait(0.5)

        # The payment rail, which is not ours and which we do not touch.
        rail = Line(LEFT * 5.6, RIGHT * 5.6, stroke_color=MUTED, stroke_width=3)
        rail.move_to(UP * 1.85)
        rail_lbl = txt("your payment rail", 19, MUTED).next_to(rail, UP, buff=0.22)

        buyer = txt("BUYER", 18, TEXT).move_to(LEFT * 5.9 + UP * 1.35)
        provider = txt("PROVIDER", 18, TEXT).move_to(RIGHT * 5.9 + UP * 1.35)

        self.play(Create(rail), FadeIn(rail_lbl), run_time=0.8)
        self.play(FadeIn(buyer), FadeIn(provider), run_time=0.4)
        self.wait(0.4)

        coin = Circle(radius=0.17, stroke_width=0, fill_color=ACCENT, fill_opacity=0.9)
        coin.move_to(rail.get_left())
        money_lbl = txt("money", 16, ACCENT).next_to(coin, DOWN, buff=0.22)

        self.play(FadeIn(coin), FadeIn(money_lbl), run_time=0.4)
        self.play(coin.animate.move_to(rail.get_right()), run_time=1.6, rate_func=linear)
        self.wait(0.5)

        # Attestor sits beside it. It never touches the rail.
        attestor = VGroup(
            panel(4.6, 1.25, stroke=BUYER),
            txt("ATTESTOR", 24, BUYER, BOLD).move_to(UP * 0.22),
            txt("receipt  +  control", 18, TEXT).move_to(DOWN * 0.22),
        ).move_to(DOWN * 0.45)

        link = DashedLine(attestor.get_top(), rail.get_bottom() + DOWN * 0.42,
                          stroke_color=BUYER, stroke_width=2, dash_length=0.15)
        gap = txt("does not touch it", 16, MUTED).move_to(attestor.get_top() + RIGHT * 1.55 + UP * 0.32)

        self.play(FadeIn(attestor, shift=UP * 0.2), run_time=0.7)
        self.play(Create(link), run_time=0.5)
        self.play(FadeIn(gap), run_time=0.4)
        self.wait(1.0)

        strikes = VGroup(
            chip("never settles", DANGER),
            chip("never transfers", DANGER),
            chip("never signs a blockchain transaction", DANGER),
        ).arrange(RIGHT, buff=0.32).move_to(DOWN * 2.55)

        for s in strikes:
            self.play(FadeIn(s, scale=0.9), run_time=0.3)
            self.wait(0.1)
        self.wait(0.9)

        beside = txt("complementary to what you already run - not a replacement",
                     22, TEXT).move_to(DOWN * 3.15)
        self.play(FadeIn(beside), run_time=0.7)
        self.wait(1.4)


# --------------------------------------------------------------------------
# 09 - Honest limits
# --------------------------------------------------------------------------
class S09(TimedScene):
    SCENE_ID = "09_honest_limits"

    def build(self):
        head = txt("THREE THINGS WE WILL NOT OVERCLAIM", 34, TEXT, BOLD).move_to(UP * 3.1)
        self.play(FadeIn(head), run_time=0.7)
        self.wait(0.6)

        rows = [
            ("01", "The witness role is a self-declaration",
             "a signature proves the signer said it - not that it independently is that node"),
            ("02", "Phase 1 disclosure is local redaction",
             "not zero-knowledge; a zero-knowledge provider plugs into the same seam in Phase 2"),
            ("03", "Evidence is retained, never deleted",
             "evidence that can quietly vanish is not evidence"),
        ]

        y = 1.55
        for idx, title, sub in rows:
            card = VGroup(
                panel(10.6, 1.45, fill=SURFACE, stroke=BORDER, sw=1.5),
                txt(idx, 20, MUTED).move_to(LEFT * 4.85),
                txt(title, 23, TEXT, BOLD).move_to(LEFT * 4.05 + UP * 0.26),
                txt(sub, 17, MUTED).move_to(LEFT * 4.05 + DOWN * 0.26),
            ).move_to(ORIGIN + UP * y)
            self.play(FadeIn(card, shift=UP * 0.15), run_time=0.8)
            self.wait(1.3)
            y -= 1.95

        closing = txt("said up front, so nothing else has to be taken on trust",
                      22, MUTED).move_to(DOWN * 3.25)
        self.play(FadeIn(closing), run_time=0.7)
        self.wait(1.3)


# --------------------------------------------------------------------------
# 10 - Close
# --------------------------------------------------------------------------
class S10(TimedScene):
    SCENE_ID = "10_close"

    def build(self):
        head = txt("WHAT EXISTS TODAY", 38, TEXT, BOLD).move_to(UP * 3.2)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        items = [
            "Scoped, expiring, revocable, spend-capped permits",
            "Ed25519 receipts, independently verifiable",
            "Price reconciliation, declared vs observed",
            "Hash-linked audit chain",
            "Buyer-side and node-side modes",
            "18 agent tools and an operator console",
        ]

        left = VGroup(*[self._row(s) for s in items[:3]])
        right = VGroup(*[self._row(s) for s in items[3:]])
        left.arrange(DOWN, buff=0.42, aligned_edge=LEFT).move_to(LEFT * 3.55 + UP * 0.55)
        right.arrange(DOWN, buff=0.42, aligned_edge=LEFT).move_to(RIGHT * 3.55 + UP * 0.55)

        # Each list item appears as the narration reaches it, rather than
        # all six landing in the first two seconds of a nineteen-second
        # scene. The left column tracks the first half of the list and
        # the right column the second.
        rows_left = list(left)
        rows_right = list(right)
        anchors = ["Permits", "receipts", "reconciliation",
                   "chain", "modes", "tools"]
        rows = rows_left + rows_right
        for row, anchor in zip(rows, anchors):
            self.wait_until(self.say(anchor) - 0.35)
            self.play(FadeIn(row, shift=UP * 0.08), run_time=0.5)
            self.wait(0.12)

        badge_txt = txt("336 automated checks passing", 20, NODE, BOLD)
        badge = VGroup(
            RoundedRectangle(corner_radius=0.28, width=badge_txt.width + 0.9, height=0.66,
                             stroke_color=NODE, stroke_width=2,
                             fill_color=NODE, fill_opacity=0.12),
            badge_txt,
        ).move_to(DOWN * 1.55)
        self.wait_until(self.say("checks") - 0.4)
        self.play(FadeIn(badge, scale=0.92), run_time=0.7)

        line = txt("it only makes the transaction provable", 30, BUYER, BOLD).move_to(DOWN * 2.65)
        self.wait_until(self.say("provable") - 0.45)
        self.play(FadeIn(line, shift=UP * 0.15), run_time=0.8)

        # The closing credit. The problem-first cut ends the same way:
        # the name is spoken, then written on screen. Here it replaces
        # the list rather than joining it, because the credit has to be
        # the last thing on the frame.
        #
        # The rows are faded out one by one: each was added to the scene
        # as its own mobject, so fading the parent groups would leave
        # the children on screen.
        #
        # The fade starts once the closing line has been said, so the
        # credit resolves as the name is spoken rather than over it.
        self.wait_until(self.say("provable") + 0.5)
        self.play(*[FadeOut(r) for r in rows],
                  FadeOut(head), FadeOut(badge), FadeOut(line), run_time=0.5)

        credit = txt("By Desire Munga", 44, TEXT, BOLD).move_to(UP * 0.35)
        self.play(FadeIn(credit, shift=UP * 0.12), run_time=0.8)

        rule = Line(LEFT * 1.9, RIGHT * 1.9, stroke_color=BORDER, stroke_width=2)
        rule.next_to(credit, DOWN, buff=0.5)
        self.play(Create(rule), run_time=0.4)

        sig = txt("attestor - the authority and attestation plane for AI agents",
                  15, MUTED).next_to(rule, DOWN, buff=0.34)
        self.play(FadeIn(sig), run_time=0.5)
        self.wait(0.05)

    @staticmethod
    def _row(s):
        mark = check_mark(NODE, size=0.19)
        t = txt(s, 16, TEXT)
        return VGroup(mark, t).arrange(RIGHT, buff=0.26)
