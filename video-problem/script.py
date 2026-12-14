"""
Attestor - second cut. A three-minute-forty explainer built around ONE
question: what is broken about AI agent transactions today, and what does
Attestor do about it?

This is a different film from video/script.py. That one answers "what is
Attestor?". This one answers the question a client asks first - "what is
broken, and what do you actually do about it?" - so the first six scenes are
the problem and the last seven are the solution and the proof.

The narration (audio/<scene>.mp3) was generated first and its measured
durations are loaded from durations.json, so each scene is padded to exactly
the length of its own narration. The visuals and the words are locked
together rather than approximately aligned.

No LaTeX is used anywhere: MathTex would need a TeX install, and this
explainer has no equations. Everything is Text in Consolas, which Manim's
Pango renderer handles cleanly, with a per-scene headline doing the work
that a formula would otherwise do.

Every claim in the narration was checked against the repo on 2026-12-12.
Three claims must never be made: that the witness role proves node identity
(it proves the declaration), that Phase 1 disclosure is zero-knowledge (it
reports zk: false), and that Attestor makes you compliant (it produces the
evidence).

Render:
  python -m manim -qh --fps 30 script.py S01 S02 ... S13
"""
import json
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

# Every scene runs its narration plus a short lead-in and tail, so the
# narration never starts on the same frame as a hard cut.
LEAD = 0.20
TAIL = 0.25

# Manim renders in whole frames, so a scene can come out a fraction of a
# frame shorter than the timeline it was given. Every scene waits this much
# past its target to absorb that rounding; the surplus is silent tail.
PAD_EPSILON = 0.08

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

    def pad(self):
        # Wait a little past the target, not exactly to it. Manim quantises
        # waits to whole frames, so a wait that lands exactly on the target
        # can render a fraction of a frame short and the scene then fails
        # the builder's duration floor. The surplus lands in the TAIL,
        # after the narration has finished, so it is silent.
        remaining = self.target() - self.time + PAD_EPSILON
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
        grid = self.backdrop()
        self.play(FadeIn(grid, run_time=1.1), run_time=1.1)
        self.wait(0.2)

        word = txt("ATTESTOR", 84, TEXT, BOLD).move_to(UP * 1.15)
        rule = Line(LEFT * 2.6, RIGHT * 2.6, stroke_color=BUYER, stroke_width=4)
        rule.next_to(word, DOWN, buff=0.32)

        self.play(Write(word), run_time=1.5)
        self.play(Create(rule), run_time=0.5)
        self.wait(0.3)

        sub = txt("Making AI agent transactions provable",
                  28, MUTED).next_to(rule, DOWN, buff=0.40)
        self.play(FadeIn(sub, shift=UP * 0.15), run_time=0.9)
        self.wait(0.5)

        chips = VGroup(
            chip("PERMITS", ACCENT),
            chip("RECEIPTS", BUYER),
            chip("RECONCILIATION", NODE),
        ).arrange(RIGHT, buff=0.42).next_to(sub, DOWN, buff=0.70)
        for c in chips:
            self.play(FadeIn(c, scale=0.88), run_time=0.30)
            self.wait(0.10)
        self.wait(1.0)

        line = txt("what the agent bought.  what it received.  what it cost.",
                   20, MUTED).move_to(DOWN * 2.55)
        self.play(FadeIn(line), run_time=0.7)
        self.wait(1.4)


# --------------------------------------------------------------------------
# 02 - The problem: unbounded authority
# --------------------------------------------------------------------------
class S02(TimedScene):
    SCENE_ID = "02_unbounded_authority"

    def build(self):
        head = heading("ONE KEY, NO LIMIT", DANGER, 38)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        agent = VGroup(
            panel(2.7, 1.15),
            txt("AGENT", 24, TEXT, BOLD).move_to(UP * 0.14),
            txt("autonomous", 16, MUTED).move_to(DOWN * 0.24),
        ).move_to(LEFT * 4.5 + UP * 1.45)

        service = VGroup(
            panel(3.0, 1.15, stroke=DANGER),
            txt("PAID AI SERVICE", 21, TEXT, BOLD).move_to(UP * 0.14),
            txt("billed per outcome", 16, MUTED).move_to(DOWN * 0.24),
        ).move_to(RIGHT * 4.5 + UP * 1.45)

        self.play(FadeIn(agent, shift=RIGHT * 0.3), run_time=0.5)
        self.play(FadeIn(service, shift=LEFT * 0.3), run_time=0.5)

        cred = Line(agent.get_right(), service.get_left(),
                    stroke_color=DANGER, stroke_width=6)
        cred_label = txt("one god-token", 21, DANGER).next_to(cred, UP, buff=0.28)

        self.play(Create(cred), run_time=0.7)
        self.play(FadeIn(cred_label), run_time=0.4)
        self.wait(0.5)

        # The token grants everything and constrains nothing.
        gaps = VGroup(
            chip("no cap", DANGER, 18),
            chip("no scope", DANGER, 18),
            chip("no expiry", DANGER, 18),
            chip("no revocation", DANGER, 18),
        ).arrange(RIGHT, buff=0.30).move_to(UP * 0.20)

        for g in gaps:
            self.play(FadeIn(g, scale=0.88), run_time=0.26)
            self.wait(0.08)
        self.wait(0.4)

        # Spend runs away.
        amounts = VGroup(
            chip("GBP 4.20", DANGER, 18),
            chip("GBP 38.60", DANGER, 18),
            chip("GBP 412.80", DANGER, 18),
        ).arrange(RIGHT, buff=0.34).move_to(DOWN * 0.95)

        self.play(FadeIn(amounts, lag_ratio=0.20), run_time=0.8)
        self.wait(0.5)

        # Two sourced figures, stated as figures.
        fact1 = VGroup(
            panel(5.9, 1.30, fill=SURFACE_2, stroke=DANGER, sw=1.6),
            txt("GBP 2,800 in 60 seconds", 21, DANGER, BOLD).move_to(UP * 0.22),
            txt("a looping agent - the case cited in MCP's own", 14, MUTED).move_to(DOWN * 0.24),
            txt("metering proposal (RFC 3229)", 14, MUTED).move_to(DOWN * 0.48),
        ).move_to(LEFT * 3.55 + DOWN * 2.20)

        fact2 = VGroup(
            panel(5.9, 1.30, fill=SURFACE_2, stroke=DANGER, sw=1.6),
            txt("77% / 17%", 21, DANGER, BOLD).move_to(UP * 0.22),
            txt("CFOs with unbudgeted agentic costs / who can", 14, MUTED).move_to(DOWN * 0.24),
            txt("stop an agent at a limit  (Bain, vendor survey)", 14, MUTED).move_to(DOWN * 0.48),
        ).move_to(RIGHT * 3.55 + DOWN * 2.20)

        self.play(FadeIn(fact1, shift=UP * 0.15), run_time=0.7)
        self.play(FadeIn(fact2, shift=UP * 0.15), run_time=0.7)
        self.wait(1.3)


# --------------------------------------------------------------------------
# 03 - The problem: the invoice is not evidence
# --------------------------------------------------------------------------
class S03(TimedScene):
    SCENE_ID = "03_invoice_not_evidence"

    def build(self):
        slip = VGroup(
            panel(5.4, 3.6, fill="#E8E3D8", stroke="#B9B2A2", sw=1.5, radius=0.08),
            txt("PAID AI SERVICE", 20, "#2A2A28", BOLD).shift(UP * 1.34),
            Line(LEFT * 2.3, RIGHT * 2.3, stroke_color="#B9B2A2", stroke_width=2)
            .shift(UP * 1.06),
            txt("outcome       1", 20, "#2A2A28").shift(UP * 0.66),
            txt("charged       8 credits", 20, "#2A2A28").shift(UP * 0.26),
            txt("output        [attached]", 20, "#2A2A28").shift(DOWN * 0.14),
            DashedLine(LEFT * 1.6, RIGHT * 1.6, stroke_color="#9A9384",
                       stroke_width=2, dash_length=0.14).shift(DOWN * 0.74),
            txt("signature", 16, "#9A9384").shift(DOWN * 1.00),
        ).move_to(LEFT * 2.35 + UP * 0.35)

        self.play(FadeIn(slip, shift=UP * 0.2), run_time=0.8)
        self.wait(0.7)

        empty = txt("...no signature", 19, "#9A9384").next_to(slip, DOWN, buff=0.26)
        self.play(FadeIn(empty), run_time=0.5)
        self.wait(0.6)

        stamp = VGroup(
            Rectangle(width=2.45, height=0.78, stroke_color=DANGER, stroke_width=4,
                      fill_color=BG, fill_opacity=0).set_opacity(0.9),
            txt("UNSIGNED", 27, DANGER, BOLD),
        ).move_to(slip.get_center() + RIGHT * 0.40 + DOWN * 0.05).rotate(-0.20)
        self.play(stamp.animate.scale(1.6).set_opacity(0), run_time=0.25)
        stamp.set_opacity(0.9).scale(1 / 1.6)
        self.play(FadeIn(stamp[0], scale=1.5), run_time=0.35)
        self.play(FadeIn(stamp[1]), run_time=0.3)
        self.wait(0.5)

        # A third party cannot check it.
        auditor = VGroup(
            Circle(radius=0.52, stroke_color=MUTED, stroke_width=3, fill_color=SURFACE,
                   fill_opacity=1),
            txt("?", 40, MUTED, BOLD),
        ).move_to(RIGHT * 4.3 + UP * 0.75)

        cross = VGroup(
            Line(LEFT * 0.24, RIGHT * 0.24, stroke_color=DANGER, stroke_width=5),
            Line(LEFT * 0.24, RIGHT * 0.24, stroke_color=DANGER, stroke_width=5).rotate(PI / 2),
        ).move_to(RIGHT * 4.3 + DOWN * 0.45)

        self.play(FadeIn(auditor), run_time=0.45)
        self.play(FadeIn(cross, scale=0.5), run_time=0.4)
        self.wait(0.4)

        ask = txt("a third party cannot check this", 20, DANGER).move_to(RIGHT * 4.3 + DOWN * 1.35)
        self.play(FadeIn(ask), run_time=0.5)
        self.wait(0.5)

        claim = txt("an invoice is not evidence", 30, TEXT, BOLD).move_to(DOWN * 2.95)
        self.play(FadeIn(claim, shift=UP * 0.15), run_time=0.7)
        self.wait(1.0)


# --------------------------------------------------------------------------
# 04 - The problem: payment rails bind the payment, not the delivery
# --------------------------------------------------------------------------
class S04(TimedScene):
    SCENE_ID = "04_payment_not_delivery"

    def build(self):
        head = heading("THE RAILS BIND THE PAYMENT", TEXT, 36)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        rows = [
            ("x402", BUYER, "signs a receipt on every 200",
             "but no amount, and no hash of the output"),
            ("AP2", NODE, "mandates, budgets, allowed payees",
             "but that is authorised intent, not delivery"),
            ("MCP", MUTED, "the 2026-07-28 specification",
             "no payment, budget, settlement or reconciliation"),
        ]

        y = 1.55
        for name, color, line1, line2 in rows:
            card = VGroup(
                panel(11.4, 1.42, fill=SURFACE, stroke=BORDER, sw=1.5),
                VGroup(
                    RoundedRectangle(corner_radius=0.22, width=1.85, height=0.52,
                                     stroke_color=color, stroke_width=1.8,
                                     fill_color=color, fill_opacity=0.12),
                    txt(name, 20, color, BOLD),
                ).move_to(LEFT * 4.45 + UP * 0.10),
                txt(line1, 18, TEXT).move_to(LEFT * 1.15 + UP * 0.24),
                txt(line2, 16, MUTED).move_to(LEFT * 1.15 + DOWN * 0.26),
            ).move_to(ORIGIN + UP * y)
            self.play(FadeIn(card, shift=UP * 0.15), run_time=0.75)
            self.wait(0.85)
            y -= 1.78

        punch = VGroup(
            txt("They bind the PAYMENT.", 30, TEXT, BOLD),
            txt("None of them binds the DELIVERY.", 30, DANGER, BOLD),
        ).arrange(DOWN, buff=0.20).move_to(DOWN * 1.62)

        self.play(LaggedStart(*[Write(p) for p in punch], lag_ratio=0.30), run_time=1.5)
        self.wait(1.2)


# --------------------------------------------------------------------------
# 05 - The problem: the logs are not yours
# --------------------------------------------------------------------------
class S05(TimedScene):
    SCENE_ID = "05_logs_not_yours"

    def build(self):
        platform = VGroup(
            panel(6.0, 2.05, stroke=MUTED),
            tag("central party", DANGER).move_to(UP * 0.66),
            txt("TRACING PLATFORM", 24, TEXT, BOLD).move_to(UP * 0.16),
            txt("logs, traces, evals - in their store", 17, MUTED).move_to(DOWN * 0.32),
        ).move_to(UP * 1.75)

        self.play(FadeIn(platform), run_time=0.7)
        self.wait(0.4)

        strips = VGroup()
        for i in range(4):
            s = RoundedRectangle(corner_radius=0.05, width=1.50, height=0.26,
                                 stroke_width=0, fill_color=MUTED, fill_opacity=0.35)
            s.move_to(platform.get_left() + LEFT * 1.60 + UP * (0.50 - i * 0.30))
            strips.add(s)
        for i in range(4):
            s = RoundedRectangle(corner_radius=0.05, width=1.50, height=0.26,
                                 stroke_width=0, fill_color=MUTED, fill_opacity=0.35)
            s.move_to(platform.get_right() + RIGHT * 1.60 + UP * (0.50 - i * 0.30))
            strips.add(s)

        self.play(FadeIn(strips, lag_ratio=0.08), run_time=0.8)
        self.wait(0.5)

        buyer = VGroup(
            panel(2.9, 1.05),
            txt("BUYER", 23, BUYER, BOLD).move_to(UP * 0.13),
            txt("you", 17, MUTED).move_to(DOWN * 0.24),
        ).move_to(LEFT * 4.4 + DOWN * 1.55)

        reach = DashedLine(buyer.get_top(), platform.get_left() + DOWN * 0.60,
                           stroke_color=BUYER, stroke_width=2.5, dash_length=0.16)
        blocked = VGroup(
            Line(LEFT * 0.22, RIGHT * 0.22, stroke_color=DANGER, stroke_width=5),
            Line(LEFT * 0.22, RIGHT * 0.22, stroke_color=DANGER, stroke_width=5).rotate(PI / 2),
        ).move_to(reach.get_end())

        self.play(FadeIn(buyer, shift=UP * 0.2), run_time=0.6)
        self.play(Create(reach), run_time=0.7)
        self.play(FadeIn(blocked, scale=0.6), run_time=0.4)
        self.wait(0.4)

        note = txt("you do not hold this", 20, DANGER).next_to(reach, RIGHT, buff=0.30)
        self.play(FadeIn(note), run_time=0.5)
        self.wait(0.5)

        trust = txt("the auditor asks you. you cannot hand it over.",
                    24, MUTED, BOLD).move_to(DOWN * 2.85)
        self.play(FadeIn(trust), run_time=0.7)
        self.wait(1.1)


# --------------------------------------------------------------------------
# 06 - The problem: the obligations are already in force
# --------------------------------------------------------------------------
class S06(TimedScene):
    SCENE_ID = "06_obligations_live"

    def build(self):
        head = txt("ALREADY IN FORCE", 34, TEXT, BOLD).move_to(UP * 3.15)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        rows = [
            ("DORA", "binding since 17 Jan 2025",
             "traceability and auditability through logging - no AI carve-out"),
            ("GDPR Art 22 + CJEU C-203/22",
             "27 Feb 2025",
             "name the criteria actually used - 'commercial practice' is not enough"),
            ("HIPAA Security Rule 45 CFR 164.312(b)",
             "binding",
             "record and examine activity in systems holding ePHI"),
            ("OMB M-25-21 / M-25-22 / M-26-14",
             "US federal buyers",
             "impact assessments an authorised official can produce"),
        ]

        y = 1.85
        for name, when, what in rows:
            card = VGroup(
                panel(12.2, 1.10, fill=SURFACE, stroke=BORDER, sw=1.5),
                txt(name, 18, ACCENT, BOLD).move_to(LEFT * 5.35 + UP * 0.14),
                txt(when, 14, MUTED).move_to(LEFT * 5.35 + DOWN * 0.26),
                txt(what, 15, TEXT).move_to(LEFT * 0.35),
            ).move_to(ORIGIN + UP * y)
            self.play(FadeIn(card, shift=UP * 0.12), run_time=0.7)
            self.wait(0.9)
            y -= 1.32

        closing = txt("all of them ask the same thing: be able to demonstrate what happened.",
                      21, TEXT).move_to(DOWN * 2.55)
        self.play(FadeIn(closing), run_time=0.8)
        self.wait(1.0)

        warn = txt("today most teams cannot.", 21, DANGER, BOLD).move_to(DOWN * 3.05)
        self.play(FadeIn(warn), run_time=0.6)
        self.wait(0.9)


# --------------------------------------------------------------------------
# 07 - The reveal: two independent witnesses
# --------------------------------------------------------------------------
class S07(TimedScene):
    SCENE_ID = "07_two_witnesses"

    def build(self):
        head = heading("TWO WITNESSES", BUYER, 40)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        buyer = VGroup(
            panel(3.3, 1.10, stroke=BUYER),
            txt("BUYER", 24, BUYER, BOLD).move_to(UP * 0.14),
            txt("records what it received", 16, MUTED).move_to(DOWN * 0.25),
        ).move_to(LEFT * 4.0 + UP * 1.35)

        provider = VGroup(
            panel(3.3, 1.10, stroke=NODE),
            txt("PROVIDER", 24, NODE, BOLD).move_to(UP * 0.14),
            txt("records what it executed", 16, MUTED).move_to(DOWN * 0.25),
        ).move_to(RIGHT * 4.0 + UP * 1.35)

        self.play(FadeIn(buyer, shift=DOWN * 0.2), run_time=0.55)
        self.play(FadeIn(provider, shift=DOWN * 0.2), run_time=0.55)
        self.wait(0.4)

        kb = key_glyph(BUYER).move_to(LEFT * 4.0 + UP * 0.30)
        kn = key_glyph(NODE).move_to(RIGHT * 4.0 + UP * 0.30)
        self.play(FadeIn(kb), Create(kn), run_time=0.65)
        self.wait(0.25)

        kb_lbl = txt("their own key", 16, BUYER).next_to(kb, DOWN, buff=0.16)
        kn_lbl = txt("their own key", 16, NODE).next_to(kn, DOWN, buff=0.16)
        self.play(FadeIn(kb_lbl), FadeIn(kn_lbl), run_time=0.45)
        self.wait(0.6)

        rec_b = VGroup(
            panel(3.6, 1.05, fill=SURFACE_2, stroke=BUYER),
            tag("signed record", BUYER).move_to(UP * 0.24),
            txt("what I received", 18, TEXT).move_to(DOWN * 0.20),
        ).move_to(LEFT * 4.0 + DOWN * 0.85)

        rec_n = VGroup(
            panel(3.6, 1.05, fill=SURFACE_2, stroke=NODE),
            tag("signed record", NODE).move_to(UP * 0.24),
            txt("what I executed", 18, TEXT).move_to(DOWN * 0.20),
        ).move_to(RIGHT * 4.0 + DOWN * 0.85)

        self.play(FadeIn(rec_b, shift=UP * 0.2), run_time=0.6)
        self.play(FadeIn(rec_n, shift=UP * 0.2), run_time=0.6)
        self.wait(0.7)

        third = VGroup(
            panel(6.4, 1.0, fill=SURFACE_2, stroke=ACCENT),
            txt("AUDITOR   /   REGULATOR   /   COUNTERPARTY", 19, ACCENT, BOLD),
        ).move_to(DOWN * 2.25)

        self.play(FadeIn(third), run_time=0.6)
        self.wait(0.3)

        a1 = Arrow(rec_b.get_bottom(), third.get_left() + LEFT * 1.30 + UP * 0.20,
                   buff=0.25, stroke_width=2.5, color=BUYER,
                   max_stroke_width_to_length_ratio=99, tip_length=0.2)
        a2 = Arrow(rec_n.get_bottom(), third.get_right() + RIGHT * 1.30 + UP * 0.20,
                   buff=0.25, stroke_width=2.5, color=NODE,
                   max_stroke_width_to_length_ratio=99, tip_length=0.2)

        self.play(GrowArrow(a1), run_time=0.55)
        self.play(GrowArrow(a2), run_time=0.55)
        self.wait(0.5)

        c1 = check_mark(BUYER).move_to(rec_b.get_bottom() + DOWN * 0.42 + RIGHT * 0.10)
        c2 = check_mark(NODE).move_to(rec_n.get_bottom() + DOWN * 0.42 + LEFT * 0.10)
        v1 = txt("Ed25519 verified", 15, BUYER).next_to(c1, RIGHT, buff=0.12)
        v2 = txt("Ed25519 verified", 15, NODE).next_to(c2, LEFT, buff=0.12)

        self.play(FadeIn(c1, scale=0.6), FadeIn(c2, scale=0.6), run_time=0.45)
        self.play(FadeIn(v1), FadeIn(v2), run_time=0.35)
        self.wait(0.6)

        pk = txt("verified with a public key alone - no cooperation needed",
                 21, TEXT).move_to(DOWN * 3.15)
        self.play(FadeIn(pk), run_time=0.7)
        self.wait(1.0)


# --------------------------------------------------------------------------
# 08 - Control: the permit
# --------------------------------------------------------------------------
class S08(TimedScene):
    SCENE_ID = "08_control"

    def build(self):
        head = heading("CONTROL, AT THE ACCESS POINT", ACCENT, 34)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        permit = VGroup(
            panel(7.4, 3.55, fill=SURFACE_2, stroke=ACCENT, sw=2),
            tag("permit", ACCENT).move_to(UP * 1.32),
            txt("scope      predict, summarise, translate", 19, TEXT).move_to(UP * 0.72),
            txt("cap        GBP 2.00", 19, TEXT).move_to(UP * 0.30),
            txt("expires    30 minutes", 19, TEXT).move_to(DOWN * 0.12),
            txt("revocable  yes", 19, TEXT).move_to(DOWN * 0.54),
            txt("bound to   one endpoint, one slot", 19, TEXT).move_to(DOWN * 0.96),
        ).move_to(ORIGIN + UP * 0.30)

        self.play(FadeIn(permit, scale=0.94), run_time=0.8)
        self.wait(0.5)

        # The cap is tested BEFORE the node is called.
        step1 = VGroup(
            Circle(radius=0.30, stroke_color=ACCENT, stroke_width=3, fill_color=BG,
                   fill_opacity=1),
            txt("1", 20, ACCENT, BOLD),
        ).move_to(LEFT * 5.0 + DOWN * 2.35)
        step2 = VGroup(
            Circle(radius=0.30, stroke_color=ACCENT, stroke_width=3, fill_color=BG,
                   fill_opacity=1),
            txt("2", 20, ACCENT, BOLD),
        ).move_to(ORIGIN + DOWN * 2.35)
        step3 = VGroup(
            Circle(radius=0.30, stroke_color=DANGER, stroke_width=3, fill_color=BG,
                   fill_opacity=1),
            txt("3", 20, DANGER, BOLD),
        ).move_to(RIGHT * 5.0 + DOWN * 2.35)

        l1 = txt("cap tested against the", 14, MUTED).next_to(step1, DOWN, buff=0.16)
        l1b = txt("declared price", 14, MUTED).next_to(l1, DOWN, buff=0.06)
        l2 = txt("node called", 14, MUTED).next_to(step2, DOWN, buff=0.16)
        l3 = txt("refused before the", 14, MUTED).next_to(step3, DOWN, buff=0.16)
        l3b = txt("money moves", 14, DANGER).next_to(l3, DOWN, buff=0.06)

        for st, lbls in ((step1, (l1, l1b)), (step2, (l2,)), (step3, (l3, l3b))):
            self.play(FadeIn(st, scale=0.85), FadeIn(VGroup(*lbls)), run_time=0.45)

        self.wait(0.6)

        loop = txt("a looping agent is stopped here", 20, ACCENT, BOLD).move_to(DOWN * 3.30)
        self.play(FadeIn(loop), run_time=0.7)
        self.wait(1.1)


# --------------------------------------------------------------------------
# 09 - Evidence: signed receipts in a hash-linked chain
# --------------------------------------------------------------------------
class S09(TimedScene):
    SCENE_ID = "09_evidence"

    def build(self):
        head = heading("EVIDENCE", BUYER, 40)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        receipt = VGroup(
            panel(6.6, 2.55, fill=SURFACE_2, stroke=BUYER, sw=2),
            tag("outcome receipt", BUYER).move_to(UP * 0.92),
            txt("outcome        1", 18, TEXT).move_to(UP * 0.40),
            txt("declared       8 credits", 18, TEXT).move_to(UP * 0.02),
            txt("observed       8 credits", 18, TEXT).move_to(DOWN * 0.36),
            txt("witness        buyer", 18, MUTED).move_to(DOWN * 0.74),
        ).move_to(LEFT * 3.55 + UP * 0.55)

        self.play(FadeIn(receipt, shift=UP * 0.2), run_time=0.8)
        self.wait(0.4)

        sig = VGroup(
            panel(3.4, 1.05, fill=SURFACE, stroke=NODE, sw=1.8),
            txt("Ed25519", 22, NODE, BOLD).move_to(UP * 0.16),
            txt("signed over the record", 14, MUTED).move_to(DOWN * 0.24),
        ).move_to(RIGHT * 4.15 + UP * 1.35)

        self.play(FadeIn(sig, scale=0.9), run_time=0.6)
        self.wait(0.3)

        # The chain, and the head anchor OUTSIDE the chain.
        blocks = VGroup()
        for i in range(4):
            b = Square(side_length=0.52, stroke_color=BUYER, stroke_width=2.5,
                       fill_color=BG, fill_opacity=1)
            b.move_to(LEFT * 2.55 + RIGHT * i * 0.72 + DOWN * 1.55)
            blocks.add(b)
        links = VGroup(*[
            Line(blocks[i].get_right(), blocks[i + 1].get_left(),
                 stroke_color=BUYER, stroke_width=2)
            for i in range(3)
        ])
        chain = VGroup(blocks, links)
        chain_lbl = txt("hash-linked chain", 15, MUTED).next_to(chain, DOWN, buff=0.22)

        self.play(FadeIn(chain, lag_ratio=0.15), run_time=0.8)
        self.play(FadeIn(chain_lbl), run_time=0.4)
        self.wait(0.5)

        anchor = VGroup(
            panel(3.5, 1.35, fill=SURFACE_2, stroke=ACCENT, sw=1.8),
            txt("HEAD ANCHOR", 17, ACCENT, BOLD).move_to(UP * 0.38),
            txt("entry count + head hash", 13, MUTED).move_to(UP * 0.04),
            txt("stored outside the chain", 13, MUTED).move_to(DOWN * 0.24),
        ).move_to(RIGHT * 4.30 + DOWN * 1.75)

        tie = DashedLine(blocks[-1].get_right() + RIGHT * 0.10,
                         anchor.get_left() + LEFT * 0.15,
                         stroke_color=ACCENT, stroke_width=2, dash_length=0.14)

        self.play(FadeIn(anchor, shift=UP * 0.15), run_time=0.7)
        self.play(Create(tie), run_time=0.5)
        self.wait(0.5)

        note = txt("a rewritten history is detected - not only a forged row",
                   19, TEXT).move_to(DOWN * 3.10)
        self.play(FadeIn(note), run_time=0.7)
        self.wait(0.9)


# --------------------------------------------------------------------------
# 10 - Reconciliation, and no money moves
# --------------------------------------------------------------------------
class S10(TimedScene):
    SCENE_ID = "10_reconciliation"

    def build(self):
        head = heading("RECONCILIATION", NODE, 38)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        left = VGroup(
            panel(4.5, 1.70, fill=SURFACE_2, stroke=NODE),
            tag("declared", NODE).move_to(UP * 0.48),
            txt("8 credits", 26, TEXT, BOLD).move_to(DOWN * 0.12),
        ).move_to(LEFT * 2.85 + UP * 1.25)

        right = VGroup(
            panel(4.5, 1.70, fill=SURFACE_2, stroke=NODE),
            tag("observed", NODE).move_to(UP * 0.48),
            txt("8 credits", 26, TEXT, BOLD).move_to(DOWN * 0.12),
        ).move_to(RIGHT * 2.85 + UP * 1.25)

        self.play(FadeIn(left, shift=RIGHT * 0.2), run_time=0.6)
        self.play(FadeIn(right, shift=LEFT * 0.2), run_time=0.6)
        self.wait(0.4)

        eq = txt("=", 34, MUTED, BOLD).move_to(ORIGIN + UP * 1.25)
        self.play(FadeIn(eq), run_time=0.4)
        self.wait(0.3)

        verdict = VGroup(
            RoundedRectangle(corner_radius=0.26, width=3.1, height=0.62,
                             stroke_color=NODE, stroke_width=2,
                             fill_color=NODE, fill_opacity=0.14),
            txt("price matches", 20, NODE, BOLD),
        ).move_to(ORIGIN + DOWN * 0.35)
        self.play(FadeIn(verdict, scale=0.9), run_time=0.6)
        self.wait(0.4)

        note = txt("the verdict is recorded on the receipt, not inferred later",
                   17, MUTED).move_to(DOWN * 1.25)
        self.play(FadeIn(note), run_time=0.6)
        self.wait(0.5)

        strikes = VGroup(
            chip("never settles", DANGER, 18),
            chip("never transfers", DANGER, 18),
            chip("never signs a chain tx", DANGER, 18),
        ).arrange(RIGHT, buff=0.30).move_to(DOWN * 2.10)

        for s in strikes:
            self.play(FadeIn(s, scale=0.9), run_time=0.28)
            self.wait(0.08)
        self.wait(0.4)

        obs = txt("a 402 is a price observation, not a payment", 18, MUTED).move_to(DOWN * 2.75)
        self.play(FadeIn(obs), run_time=0.6)
        self.wait(0.4)

        beside = txt("it sits beside the rail you already run", 21, TEXT).move_to(DOWN * 3.20)
        self.play(FadeIn(beside), run_time=0.7)
        self.wait(1.0)


# --------------------------------------------------------------------------
# 11 - What exists today
# --------------------------------------------------------------------------
class S11(TimedScene):
    SCENE_ID = "11_what_exists"

    def build(self):
        head = txt("WHAT EXISTS TODAY", 38, TEXT, BOLD).move_to(UP * 3.20)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.4)

        items = [
            "Scoped, expiring, revocable, spend-capped permits",
            "Ed25519 receipts, independently verifiable",
            "Declared-vs-observed price reconciliation",
            "Hash-linked audit chain with an outside head anchor",
            "Buyer-side and node-side modes",
            "Operator console and a policy-only knowledge box",
        ]

        left = VGroup(*[self._row(s) for s in items[:3]])
        right = VGroup(*[self._row(s) for s in items[3:]])
        left.arrange(DOWN, buff=0.40, aligned_edge=LEFT).move_to(LEFT * 3.60 + UP * 0.75)
        right.arrange(DOWN, buff=0.40, aligned_edge=LEFT).move_to(RIGHT * 3.60 + UP * 0.75)

        self.play(FadeIn(left, lag_ratio=0.18), run_time=1.0)
        self.play(FadeIn(right, lag_ratio=0.18), run_time=1.0)
        self.wait(0.6)

        badges = VGroup(
            self._badge("19 agent tools", BUYER),
            self._badge("10 read / 9 keyed", MUTED),
            self._badge("412 automated checks", NODE),
        ).arrange(RIGHT, buff=0.38).move_to(DOWN * 1.55)

        for b in badges:
            self.play(FadeIn(b, scale=0.92), run_time=0.5)
            self.wait(0.15)
        self.wait(0.7)

        suites = txt("six suites: integration, MCP end-to-end, API hardening, "
                     "routes, node-URL, spend cap", 15, MUTED).move_to(DOWN * 2.35)
        self.play(FadeIn(suites), run_time=0.7)
        self.wait(0.5)

        line = txt("working - not a prototype", 26, NODE, BOLD).move_to(DOWN * 2.95)
        self.play(FadeIn(line), run_time=0.7)
        self.wait(1.0)

    @staticmethod
    def _row(s):
        mark = check_mark(NODE, size=0.19)
        t = txt(s, 16, TEXT)
        return VGroup(mark, t).arrange(RIGHT, buff=0.26)

    @staticmethod
    def _badge(s, color):
        t = txt(s, 19, color, BOLD)
        return VGroup(
            RoundedRectangle(corner_radius=0.28, width=t.width + 0.80, height=0.62,
                             stroke_color=color, stroke_width=2,
                             fill_color=color, fill_opacity=0.12),
            t,
        )


# --------------------------------------------------------------------------
# 12 - Honest limits
# --------------------------------------------------------------------------
class S12(TimedScene):
    SCENE_ID = "12_honest_limits"

    def build(self):
        head = txt("THREE CLAIMS WE WILL NOT MAKE", 33, TEXT, BOLD).move_to(UP * 3.15)
        self.play(FadeIn(head), run_time=0.6)
        self.wait(0.5)

        rows = [
            ("01", "The witness role is a self-declaration",
             "a signature proves the signer said it - not that it independently is that node"),
            ("02", "Phase 1 disclosure is redaction",
             "not zero-knowledge; a zero-knowledge prover plugs into the same seam later"),
            ("03", "Evidence is retained, never deleted",
             "a transaction that can quietly vanish was never proved"),
        ]

        y = 1.60
        for idx, title, sub in rows:
            card = VGroup(
                panel(11.4, 1.45, fill=SURFACE, stroke=BORDER, sw=1.5),
                txt(idx, 19, MUTED).move_to(LEFT * 5.25),
                txt(title, 22, TEXT, BOLD).move_to(LEFT * 4.40 + UP * 0.26),
                txt(sub, 16, MUTED).move_to(LEFT * 4.40 + DOWN * 0.26),
            ).move_to(ORIGIN + UP * y)
            self.play(FadeIn(card, shift=UP * 0.15), run_time=0.75)
            self.wait(1.2)
            y -= 1.85

        closing = txt("and we produce the evidence - we do not make you compliant",
                      21, MUTED).move_to(DOWN * 3.25)
        self.play(FadeIn(closing), run_time=0.8)
        self.wait(1.1)


# --------------------------------------------------------------------------
# 13 - Close, and the credit
# --------------------------------------------------------------------------
class S13(TimedScene):
    SCENE_ID = "13_close"

    PERSISTENT_BACKDROP = False

    def build(self):
        grid = self.backdrop()
        self.play(FadeIn(grid, run_time=0.9), run_time=0.9)
        self.wait(0.15)

        line = VGroup(
            txt("Not compliant.", 40, MUTED, BOLD),
            txt("Provable.", 46, BUYER, BOLD),
        ).arrange(DOWN, buff=0.22).move_to(UP * 1.35)

        self.play(LaggedStart(*[Write(p) for p in line], lag_ratio=0.32), run_time=1.6)
        self.wait(0.7)

        rule = Line(LEFT * 2.4, RIGHT * 2.4, stroke_color=BORDER, stroke_width=2)
        rule.next_to(line, DOWN, buff=0.55)
        self.play(Create(rule), run_time=0.5)
        self.wait(0.4)

        credit = txt("By Desire Munga", 52, TEXT, BOLD).move_to(DOWN * 0.85)
        self.play(FadeIn(credit, shift=UP * 0.15), run_time=0.9)
        self.wait(0.6)

        sig = txt("attestor - the authority and attestation plane for AI agents",
                  16, MUTED).move_to(DOWN * 1.85)
        self.play(FadeIn(sig), run_time=0.6)
        self.wait(1.0)
