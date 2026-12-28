import type { Plugin } from "vite";
import { patch } from "../../pdf/vite.ts";

/** xterm's WebGL renderer keeps a second canvas as big as the terminal (15 MB)
 *  for the line under the link pointed at, blank otherwise. Here it has a size,
 *  and is on the page, only while there is such a line. */
export function terminalPatches(): Plugin {
  return {
    name: "terminal-patches",
    enforce: "pre",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("/addon-webgl.mjs")) return;
      return patch(code, [
        [
          "this._canvas.width=n.device.canvas.width,this._canvas.height=n.device.canvas.height,",
          'this._size=n.device.canvas,this._canvas.style.display="none",this._canvas.width=0,',
        ],
        [
          "_handleShowLinkUnderline(e){",
          '_handleShowLinkUnderline(e){this._size&&(this._canvas.width=this._size.width,this._canvas.height=this._size.height,this._canvas.style.display="");',
        ],
        [
          "_handleHideLinkUnderline(e){this._clearCurrentLink()}",
          '_handleHideLinkUnderline(e){this._clearCurrentLink(),this._canvas.style.display="none",this._canvas.width=0}',
        ],
      ], "terminal-patches");
    },
  };
}
