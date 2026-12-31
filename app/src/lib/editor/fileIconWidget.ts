// The logo of a file linked in a note's frontmatter, before its name.
import { WidgetType } from "@codemirror/view";
import { extensionOf } from "../paths";
import { CORE_LOGO_BY_EXTENSION, CORE_LOGOS } from "../ui/fileLogos";

export class FileIconWidget extends WidgetType {
  private constructor(
    /** With its dot, in lower case. */
    readonly ext: string,
    readonly logo: keyof typeof CORE_LOGOS,
  ) {
    super();
  }
  /** None for a file whose logo isn't among those always loaded. */
  static of(href: string): FileIconWidget | null {
    const ext = extensionOf(href.replace(/#.*$/, "")).toLowerCase();
    const logo = CORE_LOGO_BY_EXTENSION[ext.slice(1)];
    return logo && logo in CORE_LOGOS ? new FileIconWidget(ext, logo as keyof typeof CORE_LOGOS) : null;
  }
  eq(other: FileIconWidget) {
    return other.ext === this.ext;
  }
  describe() {
    return `icon ${this.logo}`;
  }
  toDOM() {
    const { viewBox, body } = CORE_LOGOS[this.logo];
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("cm-prop-icon");
    svg.innerHTML = body;
    return svg as unknown as HTMLElement;
  }
  ignoreEvent() {
    return false;
  }
}
