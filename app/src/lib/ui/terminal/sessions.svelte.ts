import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Orchid } from "../../app.svelte";
import type { TerminalTheme } from "../../ipc";
import { monoFor } from "../../fonts/fonts";
import { parentOf } from "../../paths";
import { errorMessage } from "../../primitives/errorMessage";
import { MAC } from "../../platform";
import { themeFor, type ThemeId } from "../../themes";

// Ghostty's own colours, for what the user's terminal doesn't set (or with
// no Ghostty): Tomorrow Night's ANSI ones. The font is the interface's.
const PALETTE = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
const GHOSTTY: TerminalTheme = {
  background: null,
  foreground: "#ffffff",
  cursor: null,
  cursorText: null,
  selectionBackground: null,
  selectionForeground: null,
  palette: ["#1d1f21", "#cc6666", "#b5bd68", "#f0c674", "#81a2be", "#b294bb", "#8abeb7", "#c5c8c6", "#666666", "#d54e53", "#b9ca4a", "#e7c547", "#7aa6da", "#c397d8", "#70c0b1", "#eaeaea"],
  fontFamily: null,
  fontSize: 13,
};

/** The terminal's background is the page's: Ghostty's stands out on it. */
const pageBackground = (theme: ThemeId) => `rgb(${themeFor(theme).bgRgb.join(", ")})`;

/** The user's terminal's look, asked for once. */
let look: Promise<TerminalTheme> | undefined;
/** Its colours in `theme`, the gaps filled with Ghostty's own. */
async function coloursOf(app: Orchid, appTheme: ThemeId): Promise<ITheme> {
  const t = await (look ??= app.backend.terminalTheme().catch(() => GHOSTTY));
  const fg = t.foreground ?? GHOSTTY.foreground!;
  const bg = pageBackground(appTheme);
  const palette = t.palette.length === 16 ? t.palette : GHOSTTY.palette;
  const theme: ITheme = {
    background: bg,
    foreground: fg,
    cursor: t.cursor ?? fg,
    cursorAccent: t.cursorText ?? bg,
    // Ghostty swaps the colours of what's selected, unless told otherwise.
    selectionBackground: t.selectionBackground ?? fg,
    selectionForeground: t.selectionForeground ?? bg,
  };
  PALETTE.forEach((name, i) => {
    theme[name] = palette[i];
    theme[`bright${name[0].toUpperCase()}${name.slice(1)}` as keyof ITheme] = palette[i + 8] as never;
  });
  return theme;
}

/** Give back the memory of a WebGL canvas no longer used, some 45 MB at a
 *  terminal's size. Only taken off the page, WebKit keeps the pictures it
 *  showed (in a session of switching tabs, several terminals' worth), and
 *  resized, till it has shown as many new ones: so a pixel, for a few frames. */
async function freeCanvas(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2");
  canvas.width = canvas.height = 1;
  canvas.style.cssText = "position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none";
  document.body.append(canvas);
  for (let i = 0; i < 4; i++) {
    gl?.clear(gl.COLOR_BUFFER_BIT);
    await new Promise(requestAnimationFrame);
  }
  canvas.remove();
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
}

class ShellTerminal {
  readonly box = document.createElement("div");
  readonly #term: Terminal;
  readonly #fit = new FitAddon();
  /** Set once its program has ended (to its exit code, or null if unknown). */
  ended = $state<number | null | undefined>(undefined);
  /** The vault it was started in. */
  #root: string | null = null;
  #opened = false;
  #webgl: WebglAddon | null = null;
  #webglIdleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Its look, once taken. */
  readonly #styled: Promise<void>;

  constructor(readonly app: Orchid) {
    this.box.className = "shell-terminal";
    const background = pageBackground(app.theme);
    this.box.style.background = background;
    this.#term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      macOptionClickForcesSelection: true,
      scrollback: 10_000,
      // Till the user's own is in, or it shows xterm's black for a moment.
      theme: { background, foreground: GHOSTTY.foreground! },
    });
    this.#term.loadAddon(this.#fit);
    this.#term.loadAddon(new WebLinksAddon((_, url) => void app.backend.openExternal(url)));
    this.#term.attachCustomKeyEventHandler((e) => {
      // A Linux terminal copies and pastes with Ctrl+Shift+C/V; off macOS
      // those are Orchid commands (insert code block, paste plain), which
      // must not win here.
      if (!MAC && e.ctrlKey && e.shiftKey && !e.altKey && (e.key === "C" || e.key === "V" || e.key === "c" || e.key === "v")) {
        if (e.type === "keydown") {
          if (e.key.toLowerCase() === "c") {
            const selection = this.#term.getSelection();
            if (selection) void navigator.clipboard.writeText(selection);
          } else {
            void navigator.clipboard.readText().then((text) => {
              // xterm's own paste, so bracketed paste is what the program
              // asked for: a shell doesn't run pasted lines as typed.
              if (text && this.ended === undefined) this.#term.paste(text);
            });
          }
        }
        return false;
      }
      return true;
    });
    // Once its program has ended, a key starts it again, in the active file's folder.
    this.#term.onData((data) => {
      if (this.ended === undefined) void app.backend.terminalWrite(data);
      else this.restart(parentOf(app.workspace.filePath ?? ""));
    });
    // The program redraws its whole screen at each new size, so while the
    // pane is resized it's told only the size the drag ends at.
    let resizing: ReturnType<typeof setTimeout> | undefined;
    this.#term.onResize(() => {
      clearTimeout(resizing);
      resizing = setTimeout(() => {
        if (this.ended === undefined && this.#root) void app.backend.terminalResize(this.#term.cols, this.#term.rows);
      }, 100);
    });
    this.#styled = this.#style();
  }

  /** Draw into the panel's `host`, starting the program in the vault at
   *  `root`, in its folder `dir`, unless it's already running in that vault. */
  show(host: HTMLElement, root: string, dir: string) {
    if (this.#webglIdleTimer !== null) {
      clearTimeout(this.#webglIdleTimer);
      this.#webglIdleTimer = null;
    }
    host.append(this.box);
    if (!this.#opened) {
      this.#term.open(this.box);
      this.#opened = true;
    }
    if (!this.#webgl) {
      // Drawn on the GPU while shown, so a program redrawing its whole screen
      // doesn't hold up the app; disposed on hide so hidden terminals don't
      // keep WebGL contexts alive.
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          if (this.#webgl === webgl) this.#webgl = null;
          webgl.dispose();
        });
        this.#term.loadAddon(webgl);
        this.#webgl = webgl;
      } catch {}
    }
    // Started at the size its font gives it.
    void this.#styled.then(() => {
      this.fit();
      if (this.#root !== root) this.start(root, dir);
      this.#term.focus();
    });
  }

  hide() {
    this.box.remove();
    // Defer WebGL disposal so switching back and forth between tabs doesn't
    // recompile shaders and rebuild the glyph atlas on every switch.
    if (this.#webgl && this.#webglIdleTimer === null) {
      this.#webglIdleTimer = setTimeout(() => {
        this.#webglIdleTimer = null;
        if (!this.box.isConnected) this.#dropWebgl();
      }, 30_000);
    }
  }

  /** Stop drawing on the GPU, giving back its memory. */
  #dropWebgl() {
    const canvas = this.box.querySelector<HTMLCanvasElement>(".xterm-screen canvas:not([class])");
    this.#webgl?.dispose();
    this.#webgl = null;
    if (canvas) void freeCanvas(canvas);
  }

  /** Fit the terminal to its box, if the box shows. */
  fit() {
    if (!this.box.isConnected || this.box.clientWidth === 0) return;
    this.#fit.fit();
  }

  /** Start its program again in the vault's folder `dir`, from a clear screen. */
  restart(dir: string) {
    if (this.#root) this.start(this.#root, dir);
  }

  start(root: string, dir: string) {
    this.#root = root;
    this.ended = undefined;
    this.#term.reset();
    const { cols, rows } = this.#term;
    void this.app.backend
      .terminalOpen(
        dir,
        cols,
        rows,
        (data) => this.#term.write(data),
        (code) => {
          this.ended = code;
          this.#term.write(`\r\n\x1b[2m[shell ended${code ? ` with code ${code}` : ""}]\x1b[0m\r\n`);
        },
      )
      .catch((e: unknown) => {
        this.ended = null;
        this.#term.write(`\x1b[31m${errorMessage(e)}\x1b[0m\r\n`);
      });
    this.#term.focus();
  }

  /** Take the user's terminal's colours and the interface's font. */
  async #style() {
    await this.setTheme(this.app.theme);
    await this.setFont(monoFor(this.app.fonts.interface), this.app.fontSizes.interface);
  }

  /** Take the colours it has in Orchid's `theme`. */
  async setTheme(theme: ThemeId) {
    const colours = await coloursOf(this.app, theme);
    if (theme !== this.app.theme) return;
    this.#term.options.theme = colours;
    this.box.style.background = colours.background ?? "";
  }

  /** Draw in `font` at `size` px, refitted to its box. */
  async setFont(font: string, size: number) {
    // Measured once it's loaded, or the cells come out the wrong width.
    await document.fonts.load(`${size}px ${font}`).catch(() => {});
    if (this.#term.options.fontFamily === font && this.#term.options.fontSize === size) return;
    this.#term.options.fontFamily = font;
    this.#term.options.fontSize = size;
    this.fit();
  }

  focus() {
    this.#term.focus();
  }
}

let terminal: ShellTerminal | undefined;

/** The window's terminal, made the first time it's asked for. */
export const terminalOf = (app: Orchid) => (terminal ??= new ShellTerminal(app));
