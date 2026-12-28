// Every call into the Rust side (mobile/src-tauri/src/lib.rs), typed.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { NoteContent } from "@orchid/shared/gen/NoteContent";
import type { SearchHit } from "@orchid/shared/gen/SearchHit";
import type { SwitchMatch } from "@orchid/shared/gen/SwitchMatch";
import type { TreeEntry } from "@orchid/shared/gen/TreeEntry";
import type { WriteOutcome } from "@orchid/shared/gen/WriteOutcome";
import { decodeTypeset } from "@orchid/shared/typeset";

export interface VaultInfo { root: string }
export interface RenderSettings { server: string; token: string }
export interface Scene { mime: string; data: string }

export const vaultInfo = () => invoke<VaultInfo>("vault_info");
export const tree = () => invoke<TreeEntry[]>("tree");
export const read = (path: string) => invoke<NoteContent>("read", { path });
export const write = (path: string, text: string, baseHash: string) =>
  invoke<WriteOutcome>("write", { path, text, baseHash });
export const create = (path: string, text = "") => invoke<string>("create", { path, text });
export const createFolder = (path: string) => invoke<void>("create_folder", { path });
export const remove = (path: string) => invoke<void>("delete", { path });
export const rename = (from: string, to: string) => invoke<void>("rename", { from, to });
export const quickSwitch = (query: string) => invoke<SwitchMatch[]>("quick_switch", { query });
export const search = (query: string) => invoke<SearchHit[]>("search", { query });
export const resolve = (from: string, target: string) => invoke<string | null>("resolve", { from, target });
export const renderMarkdown = (text: string) => invoke<string>("render_markdown", { text });
export const renderSettings = () => invoke<RenderSettings>("render_settings");
export const setRenderSettings = (settings: RenderSettings) => invoke<void>("set_render_settings", { settings });

export async function fileUrl(path: string): Promise<string> {
  return convertFileSrc(await invoke<string>("disk_path", { path }));
}

export const typeset = (kind: "latex" | "typst", path: string, text: string, have: string[]) =>
  invoke<ArrayBuffer>("render_typeset", { kind, body: { path, text, have } }).then(decodeTypeset);

export const manim = (code: string) =>
  invoke<{ scenes: Scene[] }>("render_manim", { body: { code } }).then((r) => r.scenes);
