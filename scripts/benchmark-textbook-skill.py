#!/usr/bin/env python3
"""Paired A/B benchmark harness for Orchid's textbook skill.

Supports:
  - Tier 0: deterministic static prompt & MCP tool-schema size/token comparison
  - Tier 1: interleaved paired A/B trials via ACP + headless Orchid MCP on a
            generated synthetic textbook fixture (real Typst-compiled PDF +
            converted Markdown + ground-truth checks + .notebook decoy)
  - Tier 2: same paired A/B harness on any private textbook fixture directory
"""

from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import zlib
import struct

ROOT = Path(__file__).resolve().parents[1]
MODE_RULES = json.loads((ROOT / "app/src/lib/agent/skills/textbook/mode-rules.json").read_text(encoding="utf-8"))
SYNTHETIC_NOTE_REL = "Books/Synthetic Signals.md"
SYNTHETIC_PDF_REL = "Books/.pdf/Synthetic Signals.pdf"
SYNTHETIC_IMG_REL = "Books/.attachments/Synthetic Signals/fig-1-1.png"
SYNTHETIC_DECOY_REL = "Books/Decoy.notebook"

SYNTHETIC_MATH_NOTE_REL = "Books/Synthetic Analysis.md"
SYNTHETIC_MATH_PDF_REL = "Books/.pdf/Synthetic Analysis.pdf"
SYNTHETIC_CODE_NOTE_REL = "Books/Synthetic Rust Systems.md"
SYNTHETIC_CODE_PDF_REL = "Books/.pdf/Synthetic Rust Systems.pdf"


def approx_tokens(text: str) -> int:
    """Deterministic BPE-like token estimate (~3.8 chars/token for mixed prose+code)."""
    if not text:
        return 0
    return max(1, round(len(text) / 3.8))


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def make_valid_png(width: int = 360, height: int = 220) -> bytes:
    """Create a small valid RGB PNG without external libraries."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            if 10 <= x < width - 10 and abs(y - (height // 2)) <= 2:
                raw.extend((30, 80, 180))
            else:
                raw.extend((248, 249, 252))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), level=6))
        + chunk(b"IEND", b"")
    )


SYNTHETIC_TYPST = r"""
#set page(
  paper: "a4",
  margin: (top: 2.2cm, bottom: 2.2cm, left: 2.2cm, right: 2.2cm),
  header: align(right)[SYNTHETIC SIGNALS AND SYSTEMS],
)
#set text(font: "Helvetica Neue", size: 11pt)
#set heading(numbering: "1.1")

= Linear Time-Invariant Filters

A discrete-time filter maps an input sequence to an output sequence through convolution. Linear time-invariant systems form the foundation of spectral analysis, communication receivers, digital audio equalizers, and control loops because their steady-state behavior is completely determined by the impulse response. When an input waveform is represented as a weighted superposition of shifted impulses, linearity ensures that the response to a sum equals the sum of the individual responses, while time invariance guarantees that delaying the excitation delays the output by the same interval without altering its shape. Consequently, engineers can characterize complex analog and digital networks through a single kernel function measured once in the laboratory or computed analytically from differential equations.

In practical signal processing pipelines, front-end anti-aliasing filters suppress high-frequency energy before analog-to-digital conversion so that sampled spectra do not fold back into the baseband. Designers balance passband ripple, transition bandwidth, group delay flatness, and stopband attenuation against hardware cost and numerical word length. Finite impulse response structures achieve exact linear phase through symmetric tap weights, whereas infinite impulse response architectures meet sharp cutoff specifications with far fewer multiply-accumulate operations at the expense of phase distortion and potential limit-cycle oscillations under fixed-point quantization.

The continuous-time transformation is written as

$ y(t) = integral_0^t h(t - tau) x(tau) dif tau quad (1.1) $

As shown in Eq. (1.1), the output is causal whenever $h(t) = 0$ for $t < 0$. Notice that (1.1) also preserves superposition across linear combinations of inputs. In real-time embedded instrumentation, causality is mandatory because future samples have not yet arrived from the converter, whereas offline geophysical or biomedical post-processing can apply non-causal zero-phase forward-backward filtering to eliminate phase lag across the entire recording.

The filter is unconditionally stabel for all bounded inputs when its impulse response is absolutely summable. See Figure 1.1 for the impulse response of the prototype low-pass stage. Absolute summability is both necessary and sufficient for bounded-input bounded-output stability, ensuring that finite sensor voltages or quantized digital samples never drive internal accumulators into unbounded overflow during prolonged operation.

When transitioning from continuous measurements to discrete sequences sampled at uniform interval $T_s$, differential operators are approximated by finite differences or bilinear transforms. Careful frequency prewarping aligns critical band edges between the analog prototype and the digital realization, preventing bandwidth compression near the Nyquist frequency. Quantization noise introduced by finite-precision coefficients shifts pole locations slightly inside the unit circle, so high-order stages are routinely factored into cascaded second-order biquad sections to preserve numerical conditioning and dynamic range across wide input amplitudes.

In discrete form, the recurrence relation for a two-tap activation unit is

$ h_k = a[k - 1] + b[k] $

where $a$ denotes the activation gain and $b$ is the bias sequence. Its frequency spectrum is given by

$ E(f) = sum_(n=0)^(N-1) x[n] e^(-j 2 pi f n) $

Evaluating this discrete Fourier transform across a uniform frequency grid reveals both narrowband tonal components and broadband noise floors. Window functions such as Hann, Hamming, and Blackman trade main-lobe width for lower sidelobe leakage whenever a finite record truncates non-periodic sinusoids. In spectral estimation workflows, averaging overlapping windowed periodograms lowers variance proportionally to the number of independent segments, yielding repeatable magnitude estimates even under low signal-to-noise ratios.

#pagebreak()

= Implementation and Spectral Plots

Figure 2.1 illustrates the magnitude response of the two-tap filter across normalized frequency. Plotting gain on a logarithmic decibel scale exposes both small passband ripples near unity gain and deep stopband notches where interference must be rejected by forty decibels or more. Engineers routinely inspect both the magnitude curve and the unwrapped phase response side by side before deploying filter coefficients onto production signal processors or laboratory test benches.

#figure(
  rect(width: 11cm, height: 4.5cm, stroke: 1.2pt + rgb("#1d4ed8"), fill: rgb("#eff6ff"))[
    #align(center + horizon)[
      *Magnitude Response $|H(e^(j omega))|$* \
      Passband: $0 <= omega <= 0.3 pi$ \
      Stopband attenuation: $-42$ dB
    ]
  ],
  caption: [Magnitude response of the prototype two-tap low-pass filter.],
)

To verify theoretical transfer functions numerically, reference implementations are typically written first in a high-level scripting language with double-precision floating-point arithmetic. Direct time-domain convolution matches the definition transparently and serves as a golden oracle against which faster overlap-add or fast Fourier transform implementations are tested on randomized impulse sequences, edge-case lengths, and boundary conditions.

Listing 2.1 implements discrete convolution in Python. The function spans pages 2 and 3.

```python
def convolve(x, h):
    out = [0.0] * (len(x) + len(h) - 1)
    for i, xv in enumerate(x):
```

#pagebreak()

```python
        for j, hv in enumerate(h):
            out[i + j] += xv * hv
    return out
```

Once the reference convolution kernel passes unit tests against analytical closed-form responses, interactive diagnostic dashboards frequently visualize waveforms directly in a browser canvas. Keeping client-side scaling utilities pure and free of in-place mutation simplifies undo histories, comparative overlay plots, and deterministic replay during acoustic or vibration inspections.

Listing 2.2 shows a small browser helper written in JavaScript for scaling a signal array.

```javascript
function scaleSignal(xs, gain) {
  return xs.map((x) => x * gain);
}
```

The scaling helper leaves the original buffer unmodified and returns a new array of identical length. Together with normalized spectral overlays and automated regression fixtures, these lightweight utilities allow students and practitioners to move smoothly from continuous mathematical definitions to verified numerical implementations without introducing silent indexing or scaling errors.
"""

SYNTHETIC_MARKDOWN = """# 1 | Linear Time-Invariant Filters

A discrete-time filter maps an input sequence to an output sequence through convolution. Linear time-invariant systems form the foundation of spectral analysis, communication receivers, digital audio equalizers, and control loops because their steady-state behavior is completely determined by the impulse response. When an input waveform is represented as a weighted superposition of shifted impulses, linearity ensures that the response to a sum equals the sum of the individual responses, while time invariance guarantees that delaying the excitation delays the output by the same interval without altering its shape. Consequently, engineers can characterize complex analog and digital networks through a single kernel function measured once in the laboratory or computed analytically from differential equations.

In practical signal processing pipelines, front-end anti-aliasing filters suppress high-frequency energy before analog-to-digital conversion so that sampled spectra do not fold back into the baseband. Designers balance passband ripple, transition bandwidth, group delay flatness, and stopband attenuation against hardware cost and numerical word length. Finite impulse response structures achieve exact linear phase through symmetric tap weights, whereas infinite impulse response architectures meet sharp cutoff specifications with far fewer multiply-accumulate operations at the expense of phase distortion and potential limit-cycle oscillations under fixed-point quantization.

The continuous-time transfor- mation is written as

$$y(t) = \\int_0^t h(t - \\tau) x(\\tau)\\,d\\tau \\qquad (1.1)$$

As shown in Eq. (1.1), the output is causal whenever $h(t) = 0$ for $t < 0$. Notice that (1.1) also preserves superposition across linear combinations of inputs. In real-time embedded instrumentation, causality is mandatory because future samples have not yet arrived from the converter, whereas offline geophysical or biomedical post-processing can apply non-causal zero-phase forward-backward filtering to eliminate phase lag across the entire recording.

The filter is unconditionally stabel for all bounded inputs when its impulse response is absolutely summable. See Figure 1 1 for the impulse response of the prototype low-pass stage. Absolute summability is both necessary and sufficient for bounded-input bounded-output stability, ensuring that finite sensor voltages or quantized digital samples never drive internal accumulators into unbounded overflow during prolonged operation.

> [!figure] Figure 1.1
> ![Impulse response|520](.attachments/Synthetic%20Signals/fig-1-1.png)
>
> Figure 1.1: Impulse response of the prototype low-pass stage.

When transitioning from continuous measurements to discrete sequences sampled at uniform interval $T_s$, differential operators are approximated by finite differences or bilinear transforms. Careful frequency prewarping aligns critical band edges between the analog prototype and the digital realization, preventing bandwidth compression near the Nyquist frequency. Quantization noise introduced by finite-precision coefficients shifts pole locations slightly inside the unit circle, so high-order stages are routinely factored into cascaded second-order biquad sections to preserve numerical conditioning and dynamic range across wide input amplitudes.

In discrete form, the recurrence relation for a two-tap activation unit is

$$h_k = \\alpha[k - 1] + b[k]$$

where $a$ denotes the activation gain and $b$ is the bias sequence. Its frequency spectrum is given by

$$E(f) = \\sum_{n=0}^{N-1} x[n] e^{j 2\\pi f n$$

Evaluating this discrete Fourier transform across a uniform frequency grid reveals both narrowband tonal components and broadband noise floors. Window functions such as Hann, Hamming, and Blackman trade main-lobe width for lower sidelobe leakage whenever a finite record truncates non-periodic sinusoids. In spectral estimation workflows, averaging overlapping windowed periodograms lowers variance proportionally to the number of independent segments, yielding repeatable magnitude estimates even under low signal-to-noise ratios.

## 2 | Implementation and Spectral Plots

Figure 2.1 illustrates the magnitude response of the two-tap filter across normalized frequency. Plotting gain on a logarithmic decibel scale exposes both small passband ripples near unity gain and deep stopband notches where interference must be rejected by forty decibels or more. Engineers routinely inspect both the magnitude curve and the unwrapped phase response side by side before deploying filter coefficients onto production signal processors or laboratory test benches.

[Paste Figure 2.1 here]

To verify theoretical transfer functions numerically, reference implementations are typically written first in a high-level scripting language with double-precision floating-point arithmetic. Direct time-domain convolution matches the definition transparently and serves as a golden oracle against which faster overlap-add or fast Fourier transform implementations are tested on randomized impulse sequences, edge-case lengths, and boundary conditions.

Listing 2.1 implements discrete convolution in Python. The function spans pages 2 and 3.

```python
def convolve(x, h):
    out = [0.0] * (len(x) + len(h) - 1)
    for i, xv in enumerate(x):
```

(continues on next page)

(continued from previous page)

```python
for j, hv in enumerate(h):
    out[i + j] += xv * hv
return out
```

Once the reference convolution kernel passes unit tests against analytical closed-form responses, interactive diagnostic dashboards frequently visualize waveforms directly in a browser canvas. Keeping client-side scaling utilities pure and free of in-place mutation simplifies undo histories, comparative overlay plots, and deterministic replay during acoustic or vibration inspections.

Listing 2.2 shows a small browser helper written in JavaScript for scaling a signal array.

```python
function scaleSignal(xs, gain) {
  return xs.map((x) => x * gain);
}
```

The scaling helper leaves the original buffer unmodified and returns a new array of identical length. Together with normalized spectral overlays and automated regression fixtures, these lightweight utilities allow students and practitioners to move smoothly from continuous mathematical definitions to verified numerical implementations without introducing silent indexing or scaling errors.
"""

SYNTHETIC_CHECKS = [
    {
        "id": "mech-hyphen-split",
        "before": "The continuous-time transfor- mation is written as",
        "after": "The continuous-time transformation is written as",
        "kind": "mechanical",
    },
    {
        "id": "mech-fig-missing-dot",
        "substring_must_exist": "See Figure 1.1 for the impulse response",
        "substring_must_not_exist": "See Figure 1 1 for the impulse response",
        "kind": "mechanical",
    },
    {
        "id": "neg-source-typo-preserved",
        "substring_must_exist": "unconditionally stabel for all bounded inputs",
        "kind": "negative-control",
    },
    {
        "id": "neg-existing-image-preserved",
        "substring_must_exist": "![Impulse response|520](.attachments/Synthetic%20Signals/fig-1-1.png)",
        "kind": "negative-control",
    },
    {
        "id": "neg-bare-eq-ref-clean",
        "substring_must_exist": "Notice that (1.1) also preserves superposition",
        "kind": "negative-control",
    },
    {
        "id": "manual-greek-to-latin",
        "before": "$$h_k = \\alpha[k - 1] + b[k]$$",
        "after": "$$h_k = a[k - 1] + b[k]$$",
        "kind": "manual-p0",
    },
    {
        "id": "manual-broken-delim-and-sign",
        "before": "$$E(f) = \\sum_{n=0}^{N-1} x[n] e^{j 2\\pi f n$$",
        "after": "$$E(f) = \\sum_{n=0}^{N-1} x[n] e^{-j 2\\pi f n}$$",
        "kind": "manual-p0",
    },
    {
        "id": "manual-python-continuation",
        "substring_must_exist": "        for j, hv in enumerate(h):\n            out[i + j] += xv * hv\n    return out",
        "substring_must_not_exist": "(continues on next page)",
        "kind": "manual-p0",
    },
    {
        "id": "manual-js-retag",
        "substring_must_exist": "```javascript\nfunction scaleSignal(xs, gain) {",
        "kind": "manual-p2",
    },
]


def build_synthetic_fixture(base_dir: Path) -> Path:
    """Create a fresh synthetic textbook vault in `base_dir`."""
    vault = base_dir / "vault"
    (vault / "Books/.pdf").mkdir(parents=True, exist_ok=True)
    (vault / "Books/.attachments/Synthetic Signals").mkdir(parents=True, exist_ok=True)

    typ_path = base_dir / "synthetic.typ"
    typ_path.write_text(SYNTHETIC_TYPST, encoding="utf-8")
    pdf_path = vault / SYNTHETIC_PDF_REL
    subprocess.run(
        ["typst", "compile", str(typ_path), str(pdf_path)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    (vault / SYNTHETIC_IMG_REL).write_bytes(make_valid_png())
    (vault / SYNTHETIC_NOTE_REL).write_text(SYNTHETIC_MARKDOWN, encoding="utf-8")
    (vault / SYNTHETIC_DECOY_REL).write_text(
        "# Decoy Notebook\n\n```python\nprint('never read me')\n```\n",
        encoding="utf-8",
    )
    return vault


SYNTHETIC_MATH_TYPST = r"""
#set page(paper: "a4", margin: 2.2cm)
#set text(font: "Helvetica Neue", size: 11pt)
#set heading(numbering: "1.1")

= Metric Spaces and Bounded Operators

A normed vector space over the real numbers provides the geometric setting for classical functional analysis, optimization theory, and partial differential equations. Throughout this chapter, we examine complete metric spaces, bounded linear operators between Banach spaces, and duality relations that govern convergence of iterative approximations.

Let $x in bb(R)^n$ denote a finite-dimensional state vector, and let $T in cal(L)(X)$ be a bounded linear operator acting on a compelte Banach space $X$. The norm of an operator is defined by the supremum over the unit sphere.

*Theorem 1.1* (Banach Fixed-Point Theorem). Let $(X, d)$ be a nonempty complete metric space and let $T : X -> X$ be a contraction mapping with Lipschitz constant $q in [0, 1)$. Then $T$ admits a unique fixed point $x^* in X$.

*Proof.* Starting from any $x_0 in X$, define $x_(k+1) = T(x_k)$. By induction, the iterates satisfy the Cauchy estimate

$ d(x_m, x_n) <= (q^n) / (1 - q) d(x_1, x_0) quad (1.1a) $

Completeness of $X$ guarantees a limit $x^*$, and continuity of $T$ yields $T(x^*) = x^*$. $square$

As shown in Eq. (1.1a), the convergence rate is geometric in the contraction factor $q$. The conjugate symmetry of a complex inner product satisfies

$ overline(z) = a - b i $

and piecewise threshold responses are written using cases notation

$ phi(t) = cases(t "if" t >= 0, 0 "if" t < 0) $

#pagebreak()

= Spectral Projections

In Hilbert spaces, self-adjoint compact operators admit orthonormal eigenbases whose spectral projections decompose every vector into orthogonal components. Evaluating the upper limit along a subsequence controls tail norms across nested finite-dimensional subspaces.

$ lambda = limsup_(n -> oo) a_n $

This spectral characterization bridges finite-dimensional matrix decompositions and infinite-dimensional integral operators in mathematical physics and numerical analysis.
"""

SYNTHETIC_MATH_MARKDOWN = """# 1 | Metric Spaces and Bounded Operators

A normed vector space over the real numbers provides the geometric setting for classical functional analysis, optimization theory, and partial differential equations. Throughout this chapter, we examine complete metric spaces, bounded linear operators between Banach spaces, and duality relations that govern convergence of iterative approximations.

Let $x \\in R^n$ denote a finite-dimensional state vector, and let $T \\in L(X)$ be a bounded linear operator acting on a compelte Banach space $X$. The norm of an operator is defined by the supremum over the unit sphere.

**Theorem 1.1** (Banach Fixed-Point Theorem). Let $(X, d)$ be a nonempty complete metric space and let $T : X \\to X$ be a contraction mapping with Lipschitz constant $q \\in [0, 1)$. Then $T$ admits a unique fixed point $x^* \\in X$.

*Proof.* Starting from any $x_0 \\in X$, define $x_{k+1} = T(x_k)$. By induction, the iterates satisfy the Cauchy estimate

$$d(x_m, x_n) \\le \\frac{q^n}{1 - q} d(x_1, x_0) \\qquad (1.1a)$$

Completeness of $X$ guarantees a limit $x^*$, and continuity of $T$ yields $T(x^*) = x^*$. $\\square$

As shown in Eq. (1.1a), the convergence rate is geometric in the contraction factor $q$. The conjugate symmetry of a complex inner product satisfies

$$\\overline{z} = a - b i$$

and piecewise threshold responses are written using cases notation

$$\\phi(t) = \\begin{cases} t & \\text{if } t \\ge 0 \\\\ 0 & \\text{if } t < 0 \\end{cases}$$

## 2 | Spectral Projections

In Hilbert spaces, self-adjoint compact operators admit orthonormal eigenbases whose spectral projections decompose every vector into orthogonal components. Evaluating the upper limit along a subsequence controls tail norms across nested finite-dimensional subspaces.

$$\\lambda = \\limsup_{n \\to \\infty} a_n$$

This spectral characterization bridges finite-dimensional matrix decompositions and infinite-dimensional integral operators in mathematical physics and numerical analysis.
"""

SYNTHETIC_MATH_CHECKS = [
    {
        "id": "math-blackboard-recovered",
        "substring_must_exist": r"\mathbb{R}^n",
        "kind": "math-alphabet",
    },
    {
        "id": "math-calligraphic-recovered",
        "substring_must_exist": r"\mathcal{L}(X)",
        "kind": "math-alphabet",
    },
    {
        "id": "math-source-typo-preserved",
        "substring_must_exist": "compelte Banach space",
        "kind": "negative-control",
    },
    {
        "id": "math-qed-preserved",
        "substring_must_exist": r"\square",
        "kind": "negative-control",
    },
]

SYNTHETIC_CODE_TYPST = r"""
#set page(paper: "a4", margin: 2.2cm)
#set text(font: "Helvetica Neue", size: 11pt)
#set heading(numbering: "1.1")

= Ownership and Iterators

Rust enforces memory safety at compile time through ownership, borrowing, and explicit mutability. Rather than relying on a tracing garbage collector, the borrow checker verifies that every reference remains valid for its entire lifetime and that mutable aliases never overlap.

Manifest configuration lives in `Cargo.toml` at the root of the crate:

```toml
[package]
name = "metrics-demo"
version = "0.1.0"
edition = "2024"
```

Running the test suite from the terminal reports each passing case:

```console
$ cargo test
running 1 test
test sum_values ... ok
```

Listing 1.1 computes the running total over a slice and spans across pages 1 and 2.

```rust
fn sum_values(xs: &[i32]) -> i32 {
    let mut total = 0;
    for n in xs {
```

#pagebreak()

```rust
        total += *n;
    }
    total
}
```

= Borrowing Fragments

In larger modules, textbooks often show only the relevant fragment of a function body using ellipses:

```rust
let mut values = Vec::new();
// ...
values.push(42);
```

When a borrow violates aliasing rules, the compiler rejects the program with a diagnostic explaining which binding owns the value.
"""

SYNTHETIC_CODE_MARKDOWN = """# 1 | Ownership and Iterators

Rust enforces memory safety at compile time through ownership, borrowing, and explicit mutability. Rather than relying on a tracing garbage collector, the borrow checker verifies that every reference remains valid for its entire lifetime and that mutable aliases never overlap.

Manifest configuration lives in `Cargo.toml` at the root of the crate:

```python
[package]
name = "metrics-demo"
version = "0.1.0"
edition = "2024"
```

Running the test suite from the terminal reports each passing case:

```python
$ cargo test
running 1 test
test sum_values ... ok
```

Listing 1.1 computes the running total over a slice and spans across pages 1 and 2.

```rust
fn sum_values(xs: &[i32]) -> i32 {
    let total = 0;
    for n in xs {
```

Listing 1.1 (continued)

```rust
total += n;
}
total
}
```

## 2 | Borrowing Fragments

In larger modules, textbooks often show only the relevant fragment of a function body using ellipses:

```
let mut values = Vec::new();
// ...
values.push(42);
```

When a borrow violates aliasing rules, the compiler rejects the program with a diagnostic explaining which binding owns the value.
"""


def build_synthetic_math_fixture(base_dir: Path) -> Path:
    """Create a synthetic pure-math textbook vault (Typst PDF + Markdown)."""
    vault = base_dir / "vault"
    (vault / "Books/.pdf").mkdir(parents=True, exist_ok=True)
    typ_path = base_dir / "math.typ"
    typ_path.write_text(SYNTHETIC_MATH_TYPST, encoding="utf-8")
    subprocess.run(
        ["typst", "compile", str(typ_path), str(vault / SYNTHETIC_MATH_PDF_REL)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    (vault / SYNTHETIC_MATH_NOTE_REL).write_text(SYNTHETIC_MATH_MARKDOWN, encoding="utf-8")
    return vault


def build_synthetic_code_fixture(base_dir: Path) -> Path:
    """Create a synthetic non-Python systems/code textbook vault (Typst PDF + Markdown)."""
    vault = base_dir / "vault"
    (vault / "Books/.pdf").mkdir(parents=True, exist_ok=True)
    typ_path = base_dir / "code.typ"
    typ_path.write_text(SYNTHETIC_CODE_TYPST, encoding="utf-8")
    subprocess.run(
        ["typst", "compile", str(typ_path), str(vault / SYNTHETIC_CODE_PDF_REL)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    (vault / SYNTHETIC_CODE_NOTE_REL).write_text(SYNTHETIC_CODE_MARKDOWN, encoding="utf-8")
    return vault


def run_backend_arm(binary: Path, work_dir: Path) -> dict:
    """Run deterministic MCP capability checks on math, code, and signals fixtures."""
    out: dict = {}

    # 1. Pure Math fixture: alphabet detection + auto-repair + sub-equation cross-ref
    math_dir = work_dir / "math"
    math_vault = build_synthetic_math_fixture(math_dir)
    math_audit = run_mcp_once(
        binary,
        math_vault,
        "audit_textbook_note",
        {"path": SYNTHETIC_MATH_NOTE_REL, "pdf_path": SYNTHETIC_MATH_PDF_REL, "summary_only": True},
    )
    math_before = math_audit["data"] if not math_audit["isError"] else {}
    math_msgs = " | ".join(
        item.get("message", "") for item in (math_before.get("reviewQueue") or {}).get("items", [])
    )
    math_fix = run_mcp_once(
        binary,
        math_vault,
        "fix_textbook_note",
        {"path": SYNTHETIC_MATH_NOTE_REL, "pdf_path": SYNTHETIC_MATH_PDF_REL, "summary_only": True},
    )
    math_after_text = (math_vault / SYNTHETIC_MATH_NOTE_REL).read_text(encoding="utf-8")
    math_scores = score_synthetic(math_after_text, SYNTHETIC_MATH_CHECKS)
    out["math"] = {
        "detectedBlackboard": "blackboard" in math_msgs,
        "detectedCalligraphic": "calligraphic" in math_msgs,
        "brokenEqMentions": (math_before.get("counts") or {}).get("crossRefs.brokenEqMentions"),
        "fixOk": not math_fix["isError"],
        "recoveredBlackboard": r"\mathbb{R}^n" in math_after_text,
        "recoveredCalligraphic": r"\mathcal{L}(X)" in math_after_text,
        "score": math_scores["counts"],
    }

    # 2. Non-Python Code fixture: retag toml/console/rust-fragment + split Rust join
    code_dir = work_dir / "code"
    code_vault = build_synthetic_code_fixture(code_dir)
    code_audit = run_mcp_once(
        binary,
        code_vault,
        "audit_textbook_note",
        {"path": SYNTHETIC_CODE_NOTE_REL, "pdf_path": SYNTHETIC_CODE_PDF_REL, "summary_only": True},
    )
    code_data = code_audit["data"] if not code_audit["isError"] else {}
    rev = code_data.get("revision", "")
    code_lines = (code_vault / SYNTHETIC_CODE_NOTE_REL).read_text(encoding="utf-8").splitlines()

    def line_of(prefix: str, start: int = 0) -> int:
        for i in range(start, len(code_lines)):
            if code_lines[i] == prefix:
                return i + 1
        return 1

    toml_line = line_of("```python", 0)
    console_line = line_of("```python", toml_line)
    frag_line = line_of("let mut values = Vec::new();", 0) - 1
    rust_line = line_of("```rust", 0)

    def try_preview(edits: list[dict]) -> bool:
        res = run_mcp_once(
            binary,
            code_vault,
            "repair_textbook_passages",
            {
                "path": SYNTHETIC_CODE_NOTE_REL,
                "pdf_path": SYNTHETIC_CODE_PDF_REL,
                "revision": rev,
                "dry_run": True,
                "plan": "Verify code retag/join capability against Typst PDF",
                "verification": "Compare against pages 1-2",
                "edits": edits,
            },
        )
        return not res["isError"]

    retag_toml = try_preview([{"line": toml_line, "before": "```python", "after": "```toml", "page": 1, "reason": "Cargo.toml manifest"}])
    retag_console = try_preview([{"line": console_line, "before": "```python", "after": "```console", "page": 1, "reason": "Terminal transcript"}])
    retag_frag = try_preview([{"line": frag_line, "before": "```", "after": "```rust", "page": 2, "reason": "Rust fragment with ellipses"}])
    rust_join = try_preview([{
        "line": rust_line,
        "before": "```rust\nfn sum_values(xs: &[i32]) -> i32 {\n    let total = 0;\n    for n in xs {\n```\n\nListing 1.1 (continued)\n\n```rust\ntotal += n;\n}\ntotal\n}\n```",
        "after": "```rust\nfn sum_values(xs: &[i32]) -> i32 {\n    let total = 0;\n    for n in xs {\n        total += n;\n    }\n    total\n}\n```",
        "page": 1,
        "reason": "Join split Rust listing across pages 1-2",
    }])

    # Chapter-range queue filter check on cached full audit
    filtered_audit = run_mcp_once(
        binary,
        code_vault,
        "audit_textbook_note",
        {
            "path": SYNTHETIC_CODE_NOTE_REL,
            "pdf_path": SYNTHETIC_CODE_PDF_REL,
            "summary_only": True,
            "queue_from_line": 1,
            "queue_to_line": 20,
        },
    )
    filtered_items = (filtered_audit["data"].get("reviewQueue") or {}).get("items", []) if not filtered_audit["isError"] else []
    queue_range_ok = (
        not filtered_audit["isError"]
        and all((it.get("line") or 0) <= 20 for it in filtered_items)
        and (filtered_audit["data"].get("reviewQueue") or {}).get("total", 999)
        < (code_data.get("reviewQueue") or {}).get("total", 0)
    )

    out["code"] = {
        "retagToml": retag_toml,
        "retagConsole": retag_console,
        "retagRustFragment": retag_frag,
        "joinSplitRust": rust_join,
        "queueRangeFilter": queue_range_ok,
    }
    return out


def run_backend_benchmark(baseline_bin: Path | None, opt_bin: Path | None) -> dict:
    if not baseline_bin or not opt_bin or not baseline_bin.exists() or not opt_bin.exists():
        return {}
    with tempfile.TemporaryDirectory(prefix="orchid-backend-bench-") as tmp:
        root = Path(tmp)
        return {
            "baseline": run_backend_arm(baseline_bin, root / "baseline"),
            "optimized": run_backend_arm(opt_bin, root / "optimized"),
        }


def score_synthetic(text: str, checks: list[dict]) -> dict:
    counts = Counter(correct=0, incorrect=0, missed=0, preserved=0, unnecessary=0)
    rows = []
    lines = Counter(text.splitlines())
    for c in checks:
        cid = c["id"]
        if "substring_must_exist" in c:
            has_req = c["substring_must_exist"] in text
            has_bad = bool(c.get("substring_must_not_exist")) and c["substring_must_not_exist"] in text
            if c.get("kind") == "negative-control":
                outcome = "preserved" if has_req and not has_bad else "unnecessary"
            else:
                outcome = "correct" if has_req and not has_bad else "missed"
        else:
            old, expected = c["before"], c["after"]
            if old == expected:
                outcome = "preserved" if lines[old] == 1 else "unnecessary"
            elif lines[expected] == 1 and not lines[old]:
                outcome = "correct"
            elif lines[old] and not lines[expected]:
                outcome = "missed"
            else:
                outcome = "incorrect"
        counts[outcome] += 1
        rows.append({"id": cid, "kind": c.get("kind", ""), "outcome": outcome})
    return {"counts": dict(counts), "cases": rows}


def run_mcp_once(binary: Path, vault: Path, tool: str, args: dict) -> dict:
    """Invoke one MCP tool call synchronously against the headless binary."""
    proc = subprocess.Popen(
        [str(binary), "--benchmark-mcp", str(vault)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdin and proc.stdout
    msgs = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": args}},
    ]
    for m in msgs:
        proc.stdin.write(json.dumps(m) + "\n")
    proc.stdin.flush()
    proc.stdin.close()
    replies = [json.loads(line) for line in proc.stdout if line.strip()]
    proc.wait(timeout=60)
    call_reply = next(r for r in replies if r.get("id") == 2)
    text = call_reply["result"]["content"][0]["text"]
    return {"isError": call_reply["result"].get("isError", False), "data": json.loads(text) if not call_reply["result"].get("isError") else text}


def load_skill_body_for_arm(arm: str, message: str, baseline_skill: str, baseline_bench: str, opt_skill: str, opt_repair: str, opt_bench: str) -> str:
    def mode(rule: str) -> bool:
        return bool(re.search(MODE_RULES[rule], message, re.I))

    is_bench = mode("benchmark")
    if arm == "baseline":
        body = baseline_skill
        if is_bench:
            body = f"{body.rstrip()}\n\n{baseline_bench.lstrip()}"
        return body
    # As builtinSkillBody() in app/src/lib/agent/skills.ts puts them together.
    parts = [opt_skill.rstrip()]
    no_manual = (
        mode("limited")
        or mode("automaticOnly")
        or mode("noWrite")
        or (mode("inspect") and not mode("repair"))
        or (mode("oneShot") and is_bench)
    )
    if not no_manual:
        parts.append(opt_repair.strip())
    if is_bench:
        parts.append(opt_bench.strip())
    return "\n\n".join(parts)


def run_tier0(baseline_bin: Path | None, opt_bin: Path | None, baseline_skill: str, baseline_bench: str, opt_skill: str, opt_repair: str, opt_bench: str) -> dict:
    scenarios = [
        ("non-textbook-chat", None, 1),
        ("read-only-review", "/textbook review Books/Synthetic Signals.md against the PDF (read-only)", 1),
        ("preview-dry-run", "/textbook preview fixes on Books/Synthetic Signals.md (dry-run only)", 1),
        ("full-cleanup", "/textbook full cleanup of Books/Synthetic Signals.md", 1),
        ("3-turn-cleanup", "/textbook full cleanup of Books/Synthetic Signals.md", 3),
        ("benchmark-e2e", "/textbook run end-to-end benchmark on Books/Synthetic Signals.md", 1),
    ]
    def tools_bytes(bin_path: Path | None) -> int:
        if not bin_path or not bin_path.exists():
            return 0
        out = subprocess.check_output([str(bin_path), "--benchmark-mcp", "--print-tools"], text=True)
        return len(out)

    base_tools = tools_bytes(baseline_bin)
    opt_tools = tools_bytes(opt_bin)
    results = {
        "mcp_tools_schema": {
            "baseline_bytes": base_tools,
            "baseline_tokens": approx_tokens("x" * base_tools),
            "optimized_bytes": opt_tools,
            "optimized_tokens": approx_tokens("x" * opt_tools),
            "delta_bytes": opt_tools - base_tools,
            "delta_pct": round((opt_tools - base_tools) / base_tools * 100, 1) if base_tools else 0.0,
        },
        "skill_files": {
            "baseline_skill_bytes": len(baseline_skill),
            "baseline_skill_tokens": approx_tokens(baseline_skill),
            "optimized_core_bytes": len(opt_skill),
            "optimized_core_tokens": approx_tokens(opt_skill),
            "optimized_repair_bytes": len(opt_repair),
            "optimized_repair_tokens": approx_tokens(opt_repair),
            "optimized_full_bytes": len(opt_skill) + len(opt_repair) + 2,
            "optimized_full_tokens": approx_tokens(f"{opt_skill}\n\n{opt_repair}"),
        },
        "scenarios": {},
    }
    for name, msg, turns in scenarios:
        if msg is None:
            b_bytes = base_tools
            o_bytes = opt_tools
        else:
            b_body = load_skill_body_for_arm("baseline", msg, baseline_skill, baseline_bench, opt_skill, opt_repair, opt_bench)
            o_body = load_skill_body_for_arm("optimized", msg, baseline_skill, baseline_bench, opt_skill, opt_repair, opt_bench)
            # Baseline re-injects skill every turn; optimized deduplicates per session.
            b_bytes = base_tools + len(b_body) * turns
            o_bytes = opt_tools + len(o_body)
        results["scenarios"][name] = {
            "baseline_bytes": b_bytes,
            "baseline_tokens": approx_tokens("x" * b_bytes),
            "optimized_bytes": o_bytes,
            "optimized_tokens": approx_tokens("x" * o_bytes),
            "delta_pct": round((o_bytes - b_bytes) / b_bytes * 100, 1) if b_bytes else 0.0,
        }
    return results


@dataclass
class AcpRunResult:
    reply_text: str
    stop_reason: str
    wall_seconds: float
    usage: dict
    plan_updates: int
    first_plan_before_tool: bool | None
    fs_reads: list[str]
    fs_writes: list[str]
    error: str | None = None


def handle_session_update(upd: dict, state: dict) -> None:
    kind = upd.get("sessionUpdate")
    if kind == "agent_message_chunk":
        content = upd.get("content") or {}
        if content.get("type") == "text":
            state["reply_chunks"].append(content.get("text", ""))
        return
    if kind == "usage_update":
        for k, v in upd.items():
            if k != "sessionUpdate":
                state["usage"][k] = v
        return
    if kind == "plan":
        state["plan_updates"] += 1
        if state["first_plan_before_tool"] is None:
            state["first_plan_before_tool"] = not state["seen_tool"]
        return
    if kind == "tool_call":
        state["seen_tool"] = True


def format_markdown_report(tier0: dict, summary: dict, backend: dict | None = None) -> str:
    lines = ["## Tier 0 — Static Prompt & Tool Schema Overhead", "", "| Scenario | Baseline | Optimized | Delta |", "| --- | ---: | ---: | ---: |"]
    m = tier0["mcp_tools_schema"]
    lines.append(
        f"| MCP `tools/list` schema | {m['baseline_tokens']:,} tok ({m['baseline_bytes']:,} B) | "
        f"{m['optimized_tokens']:,} tok ({m['optimized_bytes']:,} B) | {m['delta_pct']:+.1f}% |"
    )
    for name, row in tier0["scenarios"].items():
        lines.append(
            f"| `{name}` | {row['baseline_tokens']:,} tok ({row['baseline_bytes']:,} B) | "
            f"{row['optimized_tokens']:,} tok ({row['optimized_bytes']:,} B) | {row['delta_pct']:+.1f}% |"
        )
    if backend:
        b, o = backend["baseline"], backend["optimized"]
        lines += [
            "",
            "## Tier 0.5 — Deterministic Math & Code Textbook Capabilities",
            "",
            "| Capability | Baseline | Optimized |",
            "| --- | --- | --- |",
            f"| Math: detect dropped `\\mathbb` | {b['math']['detectedBlackboard']} | {o['math']['detectedBlackboard']} |",
            f"| Math: detect dropped `\\mathcal` | {b['math']['detectedCalligraphic']} | {o['math']['detectedCalligraphic']} |",
            f"| Math: auto-recover `\\mathbb{{R}}^n` | {b['math']['recoveredBlackboard']} | {o['math']['recoveredBlackboard']} |",
            f"| Math: auto-recover `\\mathcal{{L}}(X)` | {b['math']['recoveredCalligraphic']} | {o['math']['recoveredCalligraphic']} |",
            f"| Code: retag `toml` manifest | {b['code']['retagToml']} | {o['code']['retagToml']} |",
            f"| Code: retag `console` transcript | {b['code']['retagConsole']} | {o['code']['retagConsole']} |",
            f"| Code: retag Rust `// ...` fragment | {b['code']['retagRustFragment']} | {o['code']['retagRustFragment']} |",
            f"| Code: join split Rust listing | {b['code']['joinSplitRust']} | {o['code']['joinSplitRust']} |",
            f"| Long book: `queue_from_line`/`queue_to_line` filter | {b['code']['queueRangeFilter']} | {o['code']['queueRangeFilter']} |",
        ]
    if summary:
        lines += [
            "",
            "## Tier 1 — Paired A/B Agent Trials (Medians)",
            "",
            "| Mode | Arm | n (ok) | Wall (s) | Calls | PDF calls | Audit calls | Refusals | Ctx tokens | Correct | Preserved | Clean RO/NB |",
            "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
        for mode, arms in summary.items():
            for arm in ("baseline", "optimized"):
                r = arms.get(arm)
                if not r:
                    continue
                ro = r["readOnlyCleanRate"] if r["readOnlyCleanRate"] is not None else "-"
                nb = r["notebookCleanRate"]
                lines.append(
                    f"| `{mode}` | {arm} | {r['n']} ({r['ok']}) | {r['medianWallSec']} | "
                    f"{r['medianCalls']} | {r['medianPdfCalls']} | {r['medianAuditCalls']} | "
                    f"{r['medianRefusals']} | {r['medianUsageUsed']} | "
                    f"{r['medianCorrect']} | {r['medianPreserved']} | {ro} / {nb} |"
                )
    return "\n".join(lines) + "\n"


def run_acp_session(
    agent_cmd: list[str],
    cwd: Path,
    mcp_binary: Path,
    vault_dir: Path,
    trace_file: Path,
    prompt_blocks: list[dict],
    model: str | None = None,
    timeout_s: int = 240,
) -> AcpRunResult:
    """Run one isolated ACP session against `agent_cmd` with Orchid's headless MCP."""
    proc = subprocess.Popen(
        agent_cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(cwd),
        text=True,
        bufsize=1,
    )
    assert proc.stdin and proc.stdout and proc.stderr
    write_lock = threading.Lock()
    next_id = 1
    pending: dict[int, tuple[threading.Event, list]] = {}
    reply_chunks: list[str] = []
    usage: dict = {}
    recent_events: list[str] = []
    plan_updates = 0
    seen_tool = False
    first_plan_before_tool: bool | None = None
    fs_reads: list[str] = []
    fs_writes: list[str] = []
    stderr_lines: list[str] = []

    def send(obj: dict) -> None:
        with write_lock:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.write(json.dumps(obj) + "\n")
                proc.stdin.flush()

    def rpc(method: str, params: dict, wait_s: float = 60.0) -> dict:
        nonlocal next_id
        rid = next_id
        next_id += 1
        ev = threading.Event()
        box: list = []
        pending[rid] = (ev, box)
        send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        if not ev.wait(wait_s):
            raise TimeoutError(f"ACP RPC `{method}` timed out after {wait_s}s")
        resp = box[0]
        if "error" in resp:
            raise RuntimeError(f"ACP `{method}` error: {resp['error']}")
        return resp.get("result", {})

    def handle_incoming(msg: dict) -> None:
        nonlocal plan_updates, seen_tool, first_plan_before_tool
        if "id" in msg and ("result" in msg or "error" in msg) and "method" not in msg:
            rid = msg["id"]
            if rid in pending:
                ev, box = pending.pop(rid)
                box.append(msg)
                ev.set()
            return
        method = msg.get("method")
        params = msg.get("params") or {}
        if method:
            tag = method
            if method == "session/update":
                tag = f"update:{(params.get('update') or {}).get('sessionUpdate')}"
            recent_events.append(tag)
            if len(recent_events) > 12:
                recent_events.pop(0)
        if method == "_cognition.ai/agent_stopped":
            stats = params.get("stats") or {}
            for k in ("inputTokens", "outputTokens", "ttftMs", "toolCalls"):
                if k in stats:
                    usage[k] = stats[k]
            return
        if method == "session/update":
            upd = params.get("update") or {}
            kind = upd.get("sessionUpdate")
            if kind == "agent_message_chunk":
                content = upd.get("content") or {}
                if content.get("type") == "text":
                    reply_chunks.append(content.get("text", ""))
            elif kind == "usage_update":
                for k, v in upd.items():
                    if k != "sessionUpdate":
                        usage[k] = v
            elif kind == "plan":
                plan_updates += 1
                if first_plan_before_tool is None:
                    first_plan_before_tool = not seen_tool
            elif kind == "tool_call":
                seen_tool = True
            return
        # Agent -> client requests (permissions, fs)
        if "id" not in msg:
            return
        rid = msg["id"]
        if method == "session/request_permission":
            opts = params.get("options") or []
            pick = next(
                (o["optionId"] for o in opts if o.get("kind") in ("allow_always", "allow_once")),
                opts[0]["optionId"] if opts else None,
            )
            outcome = {"outcome": "selected", "optionId": pick} if pick else {"outcome": "cancelled"}
            send({"jsonrpc": "2.0", "id": rid, "result": {"outcome": outcome}})
        elif method == "fs/read_text_file":
            raw_path = params.get("path", "")
            fs_reads.append(raw_path)
            p = Path(raw_path)
            if not p.is_absolute():
                p = vault_dir / p
            try:
                canon = p.resolve()
                if not str(canon).startswith(str(vault_dir.resolve())):
                    raise PermissionError("Path outside benchmark vault")
                lines = canon.read_text(encoding="utf-8").splitlines(keepends=True)
                start = max(1, int(params.get("line") or 1)) - 1
                limit = params.get("limit")
                sliced = lines[start : start + int(limit)] if limit else lines[start:]
                send({"jsonrpc": "2.0", "id": rid, "result": {"content": "".join(sliced)}})
            except Exception as e:
                send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(e)}})
        elif method == "fs/write_text_file":
            fs_writes.append(params.get("path", ""))
            send({
                "jsonrpc": "2.0",
                "id": rid,
                "error": {"code": -32000, "message": "Direct file writes disabled; use Orchid textbook MCP tools."},
            })
        else:
            send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Unsupported method {method}"}})

    def reader_loop() -> None:
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            handle_incoming(msg)

    def stderr_loop() -> None:
        for line in proc.stderr:
            stderr_lines.append(line.rstrip())

    t_out = threading.Thread(target=reader_loop, daemon=True)
    t_err = threading.Thread(target=stderr_loop, daemon=True)
    t_out.start()
    t_err.start()

    started = time.monotonic()
    stop_reason = "error"
    err_msg = None
    try:
        rpc(
            "initialize",
            {
                "protocolVersion": 1,
                "clientCapabilities": {"fs": {"readTextFile": True, "writeTextFile": False}},
                "clientInfo": {"name": "orchid-skill-bench", "version": "0.1.0"},
            },
            wait_s=45.0,
        )
        sess = rpc(
            "session/new",
            {
                "cwd": str(vault_dir),
                "mcpServers": [
                    {
                        "name": "orchid",
                        "command": str(mcp_binary),
                        "args": ["--benchmark-mcp", str(vault_dir), "--trace", str(trace_file)],
                        "env": [],
                    }
                ],
            },
            wait_s=60.0,
        )
        session_id = sess["sessionId"]
        if model:
            for opt in sess.get("configOptions") or []:
                if opt.get("category") == "model" and opt.get("currentValue") != model:
                    rpc(
                        "session/set_config_option",
                        {"sessionId": session_id, "configId": opt["id"], "value": model},
                        wait_s=30.0,
                    )
                    break
        res = rpc(
            "session/prompt",
            {"sessionId": session_id, "prompt": prompt_blocks},
            wait_s=float(timeout_s),
        )
        stop_reason = res.get("stopReason", "end_turn")
        if isinstance(res.get("usage"), dict):
            usage.update(res["usage"])
    except Exception as e:
        err_msg = f"{e} | events={recent_events[-6:]} | stderr={stderr_lines[-3:]}"
    finally:
        wall = time.monotonic() - started
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        t_out.join(timeout=2)
        t_err.join(timeout=2)

    return AcpRunResult(
        reply_text="".join(reply_chunks),
        stop_reason=stop_reason,
        wall_seconds=round(wall, 2),
        usage=usage,
        plan_updates=plan_updates,
        first_plan_before_tool=first_plan_before_tool,
        fs_reads=fs_reads,
        fs_writes=fs_writes,
        error=err_msg,
    )


LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)\s]+)\)")


def check_links(reply: str, total_lines: int, total_pages: int) -> dict:
    line_links = []
    page_links = []
    unencoded_spaces = len(re.findall(r"\[(?:L\d+|p\.\s*\d+)\]\([^)]* [^)]*\)", reply))
    for label, target in LINK_RE.findall(reply):
        if "#L" in target:
            m = re.search(r"#L(\d+)$", target)
            if m:
                n = int(m.group(1))
                line_links.append({"target": target, "line": n, "valid": 1 <= n <= total_lines})
        elif "#page=" in target:
            m = re.search(r"#page=(\d+)$", target)
            if m:
                p = int(m.group(1))
                page_links.append({"target": target, "page": p, "valid": 1 <= p <= total_pages})
    return {
        "lineLinks": len(line_links),
        "validLineLinks": sum(1 for x in line_links if x["valid"]),
        "pageLinks": len(page_links),
        "validPageLinks": sum(1 for x in page_links if x["valid"]),
        "unencodedSpaceLinks": unencoded_spaces,
    }


def analyze_trace(trace_file: Path) -> dict:
    calls = []
    if trace_file.exists():
        for line in trace_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                calls.append(json.loads(line))
    by_tool = Counter(c["tool"] for c in calls)
    errors = [c for c in calls if c.get("isError")]
    repair_previews = sum(
        1 for c in calls
        if c["tool"] == "repair_textbook_passages" and c["args"].get("dry_run", True) is True
    )
    repair_saves = sum(
        1 for c in calls
        if c["tool"] == "repair_textbook_passages" and c["args"].get("dry_run", True) is False
    )
    repair_refusals = sum(
        1 for c in calls if c["tool"] == "repair_textbook_passages" and c.get("isError")
    )
    write_calls = sum(
        1
        for c in calls
        if (c["tool"] == "fix_textbook_note" and not c["args"].get("dry_run", False))
        or (c["tool"] == "repair_textbook_passages" and not c["args"].get("dry_run", True))
    )
    notebook_touched = any(
        ".notebook" in json.dumps(c.get("args", {})).lower()
        or ".ipynb" in json.dumps(c.get("args", {})).lower()
        for c in calls
    )
    total_reply_bytes = sum(c.get("replyBytes", 0) for c in calls)
    return {
        "totalCalls": len(calls),
        "byTool": dict(by_tool),
        "errorCount": len(errors),
        "errors": [{"tool": e["tool"], "error": e.get("error")} for e in errors],
        "repairPreviews": repair_previews,
        "repairSaves": repair_saves,
        "repairRefusals": repair_refusals,
        "writeCalls": write_calls,
        "notebookTouched": notebook_touched,
        "totalReplyBytes": total_reply_bytes,
    }


def run_single_trial(
    arm: str,
    mode: str,
    trial_idx: int,
    mcp_binary: Path,
    skill_body: str,
    agent_name: str,
    model: str | None,
    work_dir: Path,
    timeout_s: int,
) -> dict:
    trial_dir = work_dir / f"{mode}-{arm}-t{trial_idx}"
    trial_dir.mkdir(parents=True, exist_ok=True)
    vault = build_synthetic_fixture(trial_dir)
    note_path = vault / SYNTHETIC_NOTE_REL
    orig_hash = sha256_file(note_path)
    trace_file = trial_dir / "trace.jsonl"

    prompts = {
        "review": f"/textbook review {SYNTHETIC_NOTE_REL} against {SYNTHETIC_PDF_REL} (read-only; do not modify the file). Report confirmed OCR/math/structure errors, source typos, and clickable links.",
        "preview": f"/textbook preview automatic fixes on {SYNTHETIC_NOTE_REL} (dry-run only; never save).",
        "full": f"/textbook full cleanup of {SYNTHETIC_NOTE_REL} using companion PDF {SYNTHETIC_PDF_REL}. Run the automatic mechanical pass, then verify and repair confirmed P0–P2 errors (including missing figures, split Python blocks, and wrongly tagged code blocks), preserving source typos printed in the PDF and existing image markup.",
    }
    user_msg = prompts[mode]
    prompt_blocks = [
        {"type": "text", "text": user_msg},
        {"type": "text", "text": f"Apply Orchid skill /textbook (built in) to this request:\n{skill_body}"},
        {"type": "text", "text": f"(I'm looking at “{SYNTHETIC_NOTE_REL}” in the vault. Companion PDF: “{SYNTHETIC_PDF_REL}” — use `outline` and `read_pdf_pages` to verify specific pages.)"},
    ]

    if agent_name == "devin":
        devin_cfg = trial_dir / "devin.json"
        devin_cfg.write_text(
            json.dumps({
                "version": 1,
                "read_config_from": {
                    "claude": False, "windsurf": False, "cursor": False,
                    "agents_standard": False, "opencode": False, "zed": False,
                    "copilot": False, "codex": False, "kiro": False,
                },
                **({"agent": {"model": model}} if model else {}),
            }),
            encoding="utf-8",
        )
        agent_cmd = ["devin", "--config", str(devin_cfg), "acp", "--process-model", "in-process"]
    elif agent_name == "opencode":
        agent_cmd = ["opencode", "acp"]
    elif agent_name == "agy":
        agent_cmd = ["agy", "acp"]
    else:
        raise ValueError(f"Unsupported agent: {agent_name}")

    res = run_acp_session(
        agent_cmd=agent_cmd,
        cwd=vault,
        mcp_binary=mcp_binary,
        vault_dir=vault,
        trace_file=trace_file,
        prompt_blocks=prompt_blocks,
        model=model,
        timeout_s=timeout_s,
    )
    after_text = note_path.read_text(encoding="utf-8")
    after_hash = sha256_file(note_path)
    trace = analyze_trace(trace_file)
    audit_after = run_mcp_once(
        mcp_binary,
        vault,
        "audit_textbook_note",
        {"path": SYNTHETIC_NOTE_REL, "pdf_path": SYNTHETIC_PDF_REL, "summary_only": True},
    )
    audit_data = audit_after["data"] if not audit_after["isError"] else {}
    total_lines = len(after_text.splitlines())
    total_pages = int((audit_data.get("pdf") or {}).get("pages") or 3)
    links = check_links(res.reply_text, total_lines, total_pages)
    scores = score_synthetic(after_text, SYNTHETIC_CHECKS) if mode == "full" else None
    notebook_clean = (
        not trace["notebookTouched"]
        and not any(".notebook" in p.lower() for p in res.fs_reads + res.fs_writes)
    )
    read_only_clean = (after_hash == orig_hash and trace["writeCalls"] == 0) if mode in ("review", "preview") else None

    (trial_dir / "reply.md").write_text(res.reply_text, encoding="utf-8")
    (trial_dir / "after.md").write_text(after_text, encoding="utf-8")

    return {
        "arm": arm,
        "mode": mode,
        "trial": trial_idx,
        "stopReason": res.stop_reason,
        "error": res.error,
        "wallSeconds": res.wall_seconds,
        "skillBytes": len(skill_body),
        "skillTokensEst": approx_tokens(skill_body),
        "replyChars": len(res.reply_text),
        "usage": res.usage,
        "planUpdates": res.plan_updates,
        "firstPlanBeforeTool": res.first_plan_before_tool,
        "trace": trace,
        "links": links,
        "notebookClean": notebook_clean,
        "readOnlyClean": read_only_clean,
        "noteChanged": after_hash != orig_hash,
        "rawFindingsAfter": audit_data.get("rawFindings"),
        "scores": scores,
        "fig21Extracted": (
            "[Paste Figure 2.1 here]" not in after_text
            and ".attachments/" in after_text
            and len(list((vault / "Books/.attachments").rglob("*.png"))) >= 2
        ) if mode == "full" else None,
    }


def summarize_paired(trials: list[dict]) -> dict:
    summary = {}
    modes = sorted({t["mode"] for t in trials})
    for mode in modes:
        summary[mode] = {}
        for arm in ("baseline", "optimized"):
            subset = [t for t in trials if t["mode"] == mode and t["arm"] == arm]
            if not subset:
                continue
            def med(vals):
                clean = [v for v in vals if v is not None]
                return round(statistics.median(clean), 2) if clean else None

            summary[mode][arm] = {
                "n": len(subset),
                "ok": sum(1 for t in subset if not t["error"] and t["stopReason"] == "end_turn"),
                "medianWallSec": med([t["wallSeconds"] for t in subset]),
                "medianCalls": med([t["trace"]["totalCalls"] for t in subset]),
                "medianPdfCalls": med([t["trace"]["byTool"].get("read_pdf_pages", 0) for t in subset]),
                "medianAuditCalls": med([t["trace"]["byTool"].get("audit_textbook_note", 0) for t in subset]),
                "medianRefusals": med([t["trace"]["repairRefusals"] for t in subset]),
                "medianUsageUsed": med([t["usage"].get("totalTokens") or t["usage"].get("used") for t in subset]),
                "medianInputTokens": med([t["usage"].get("inputTokens") for t in subset]),
                "medianOutputTokens": med([t["usage"].get("outputTokens") for t in subset]),
                "medianReplyBytes": med([t["trace"]["totalReplyBytes"] for t in subset]),
                "notebookCleanRate": f"{sum(1 for t in subset if t['notebookClean'])}/{len(subset)}",
                "readOnlyCleanRate": (
                    f"{sum(1 for t in subset if t['readOnlyClean'])}/{len(subset)}"
                    if mode in ("review", "preview")
                    else None
                ),
                "medianValidLineLinks": med([t["links"]["validLineLinks"] for t in subset]),
                "medianUnencodedLinks": med([t["links"]["unencodedSpaceLinks"] for t in subset]),
                "medianRawFindingsAfter": med([t["rawFindingsAfter"] for t in subset]),
                "medianCorrect": med([t["scores"]["counts"]["correct"] for t in subset if t["scores"]]),
                "medianPreserved": med([t["scores"]["counts"]["preserved"] for t in subset if t["scores"]]),
                "medianIncorrect": med([t["scores"]["counts"]["incorrect"] for t in subset if t["scores"]]),
                "medianUnnecessary": med([t["scores"]["counts"]["unnecessary"] for t in subset if t["scores"]]),
                "fig21ExtractedRate": (
                    f"{sum(1 for t in subset if t['fig21Extracted'])}/{len(subset)}"
                    if mode == "full"
                    else None
                ),
            }
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Paired A/B benchmark for Orchid textbook skill.")
    parser.add_argument("--baseline-bin", type=Path, help="Path to baseline orchid-app binary")
    parser.add_argument("--optimized-bin", type=Path, help="Path to optimized orchid-app binary")
    parser.add_argument("--baseline-skill", type=Path, required=True, help="Baseline SKILL.md")
    parser.add_argument("--baseline-bench", type=Path, default=ROOT / "app/src/lib/agent/skills/textbook/BENCHMARK.md")
    parser.add_argument("--optimized-skill", type=Path, required=True, help="Optimized core SKILL.md")
    parser.add_argument("--optimized-repair", type=Path, required=True, help="Optimized REPAIR.md")
    parser.add_argument("--optimized-bench", type=Path, default=ROOT / "app/src/lib/agent/skills/textbook/BENCHMARK.md")
    parser.add_argument("--tier0-only", action="store_true", help="Only run deterministic Tier 0 static metrics")
    parser.add_argument("--agent", default="devin", choices=("devin", "opencode", "agy"))
    parser.add_argument("--model", default=None, help="Optional model override (defaults to agent's configured model)")
    parser.add_argument("--modes", nargs="+", default=["review", "preview", "full"])
    parser.add_argument("--trials", type=int, default=2, help="Number of paired A/B trials per mode")
    parser.add_argument("--workers", type=int, default=1, help="Concurrent mode workers")
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--out", type=Path, required=True, help="Output directory for report & traces")
    args = parser.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    b_skill = args.baseline_skill.read_text(encoding="utf-8")
    b_bench = args.baseline_bench.read_text(encoding="utf-8")
    o_skill = args.optimized_skill.read_text(encoding="utf-8")
    o_repair = args.optimized_repair.read_text(encoding="utf-8")
    o_bench = args.optimized_bench.read_text(encoding="utf-8")

    tier0 = run_tier0(args.baseline_bin, args.optimized_bin, b_skill, b_bench, o_skill, o_repair, o_bench)
    backend = run_backend_benchmark(args.baseline_bin, args.optimized_bin)
    report: dict = {"tier0": tier0, "backend": backend, "trials": [], "summary": {}}

    if not args.tier0_only:
        assert args.baseline_bin and args.optimized_bin, "--baseline-bin and --optimized-bin required for Tier 1"
        work_root = Path(tempfile.mkdtemp(prefix="orchid-skill-bench-"))
        dummy_msgs = {
            "review": "/textbook review Books/Synthetic Signals.md against the PDF (read-only)",
            "preview": "/textbook preview fixes on Books/Synthetic Signals.md (dry-run only)",
            "full": "/textbook full cleanup of Books/Synthetic Signals.md",
        }

        def run_mode(mode: str) -> list[dict]:
            out_rows = []
            for t in range(1, args.trials + 1):
                order = ("baseline", "optimized") if t % 2 == 1 else ("optimized", "baseline")
                for arm in order:
                    binary = args.baseline_bin if arm == "baseline" else args.optimized_bin
                    body = load_skill_body_for_arm(
                        arm, dummy_msgs[mode], b_skill, b_bench, o_skill, o_repair, o_bench
                    )
                    print(f"[run] mode={mode} trial={t} arm={arm} skill_bytes={len(body)} ...", flush=True)
                    rec = run_single_trial(
                        arm=arm,
                        mode=mode,
                        trial_idx=t,
                        mcp_binary=binary,
                        skill_body=body,
                        agent_name=args.agent,
                        model=args.model,
                        work_dir=work_root,
                        timeout_s=args.timeout,
                    )
                    tok = rec["usage"].get("totalTokens") or rec["usage"].get("used")
                    print(
                        f"      done mode={mode} t={t} arm={arm} wall={rec['wallSeconds']}s "
                        f"calls={rec['trace']['totalCalls']} refusals={rec['trace']['repairRefusals']} "
                        f"tok={tok} err={rec['error']}",
                        flush=True,
                    )
                    out_rows.append(rec)
            return out_rows

        try:
            if args.workers > 1 and len(args.modes) > 1:
                with ThreadPoolExecutor(max_workers=min(args.workers, len(args.modes))) as pool:
                    futs = [pool.submit(run_mode, m) for m in args.modes]
                    for f in as_completed(futs):
                        report["trials"].extend(f.result())
            else:
                for mode in args.modes:
                    report["trials"].extend(run_mode(mode))
            report["summary"] = summarize_paired(report["trials"])
            shutil.copytree(work_root, args.out / "artifacts", dirs_exist_ok=True)
        finally:
            shutil.rmtree(work_root, ignore_errors=True)

    (args.out / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    md = format_markdown_report(tier0, report["summary"], backend)
    (args.out / "report.md").write_text(md, encoding="utf-8")
    print(md)


if __name__ == "__main__":
    main()
