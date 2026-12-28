#set page(margin: 2cm, numbering: "1")
#set text(size: 11pt)
#set heading(numbering: "1.1")

= Live Typesetting in Orchid

Edit this `.typ` file and watch the compiled pages update beside the editor as you type. Click anywhere in the preview to jump to its source line, or open the Command Palette (`⌘P`) and run *Export as PDF*.

== Energy–Momentum & Integrals

Relativistic energy–momentum relation:

$ E^2 = (p c)^2 + (m_0 c^2)^2 $

Gaussian integral and Euler's identity:

$ integral_(-infinity)^infinity e^(-x^2) dif x = sqrt(pi), quad e^(i pi) + 1 = 0 $

== Supported Typesetting Formats

#table(
  columns: (auto, auto, 1fr),
  inset: 8pt,
  align: horizon,
  [*Format*], [*Engine*], [*Highlights*],
  [`.typ`], [Built-in Typst], [Instant live compile, `@preview/*` packages, PDF export],
  [`.tex`], [System TeX], [Live preview, SyncTeX jump-to-source, PDF export],
)
