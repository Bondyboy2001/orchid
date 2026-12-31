// What the chats of one window share: their list and settings, page marks,
// saves, and which turns overlap.
import type { ChatMeta } from "../agent/history";
import type { CopilotSettings } from "../agent/agents";
import { BoundedMap } from "../boundedMap";
import type { Copilot } from "./copilot.svelte";

/** What one turn is known to have written, and whether another ran alongside it. */
export interface TurnWrites {
  /** Vault paths its own tools edited. */
  edited: Set<string>;
  shared: boolean;
}

/** What the chats of one window share. */
export class CopilotHub {
  readonly instances = new Set<Copilot>();
  /** Agents asked for their models this run. */
  readonly surveyed = new Set<string>();
  readonly pdfPageMarks = new BoundedMap<string, { length: number; marks: { page: number; at: number }[] }>(32);
  /** Saves, one after another. */
  saving: Promise<void> = Promise.resolve();

  register(instance: Copilot) {
    this.instances.add(instance);
  }

  unregister(instance: Copilot) {
    this.instances.delete(instance);
  }

  syncChats(chats: ChatMeta[], source: Copilot) {
    for (const other of this.instances) {
      if (other !== source) other.chats = chats.map((c) => ({ ...c }));
    }
  }

  syncSettings(settings: CopilotSettings, source: Copilot) {
    for (const other of this.instances) {
      if (other === source) continue;
      other.settings.defaultModel = settings.defaultModel;
      other.settings.defaultEffort = settings.defaultEffort;
      other.settings.efforts = { ...settings.efforts };
      other.settings.catalog = { ...settings.catalog };
      if (settings.surveyedAt) other.settings.surveyedAt = { ...settings.surveyedAt };
      other.settings.catalogVersion = settings.catalogVersion;
      other.settings.unavailable = [...settings.unavailable];
      other.settings.recentModels = settings.recentModels ? [...settings.recentModels] : undefined;
      other.settings.customAgents = settings.customAgents ? [...settings.customAgents] : undefined;
      other.settings.off = settings.off ? [...settings.off] : undefined;
    }
  }

  /** Another Copilot instance that currently has `chatId` open or running. */
  ownerOf(chatId: string, exclude: Copilot): Copilot | null {
    for (const other of this.instances) {
      if (other === exclude) continue;
      if (other.chatId === chatId || other.runningChats.includes(chatId)) return other;
    }
    return null;
  }

  /** Turns under way in any chat of the window, on screen or behind it. */
  readonly #turns = new Set<TurnWrites>();

  /** Note a turn starting. While two overlap, what a checkpoint finds changed
   *  can't be told apart, so each then answers only for its own edits. */
  beginTurn(): TurnWrites {
    const turn: TurnWrites = { edited: new Set(), shared: this.#turns.size > 0 };
    for (const other of this.#turns) other.shared = true;
    this.#turns.add(turn);
    return turn;
  }

  endTurn(turn: TurnWrites) {
    this.#turns.delete(turn);
  }
}
