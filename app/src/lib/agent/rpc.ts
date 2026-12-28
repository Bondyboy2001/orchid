// JSON-RPC 2.0 over a line transport (one message per line), both ways: the
// agent calls us (file reads, permission questions) as we call it. Knows
// nothing of ACP or of how lines travel.
import { errorMessage } from "../primitives/errorMessage";

type Id = number | string;

interface Message {
  jsonrpc?: "2.0";
  id?: Id | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** An error reply, ours to the agent or the agent's to us. */
export class RpcFailure extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Standard JSON-RPC codes. */
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

type RequestHandler = (method: string, params: unknown) => Promise<unknown>;
type NotificationHandler = (method: string, params: unknown) => void;

export class RpcConnection {
  #send: (line: string) => void | Promise<void>;
  #nextId = 1;
  #pending = new Map<Id, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #closed: Error | null = null;
  onRequest: RequestHandler = async (method) => {
    throw new RpcFailure(METHOD_NOT_FOUND, `Method not found: ${method}`);
  };
  onNotification: NotificationHandler = () => {};

  constructor(send: (line: string) => void | Promise<void>) {
    this.#send = send;
  }

  /** Call `method`; resolves with its result, rejects with `RpcFailure`. */
  request<T>(method: string, params: unknown): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    if (!this.#closed) this.#write({ jsonrpc: "2.0", method, params });
  }

  /** Handle one line from the other side. Lines that aren't JSON-RPC
   *  (a stray log line) are ignored. */
  receive(line: string) {
    let msg: Message;
    try {
      msg = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null) return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) this.onNotification(msg.method, msg.params);
      else void this.#answer(msg.id, msg.method, msg.params);
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const call = this.#pending.get(msg.id);
    if (!call) return;
    this.#pending.delete(msg.id);
    if (msg.error) call.reject(new RpcFailure(msg.error.code, msg.error.message, msg.error.data));
    else call.resolve(msg.result ?? null);
  }

  /** The other side is gone: calls still waiting fail with `reason`. */
  close(reason: Error) {
    this.#closed = reason;
    for (const call of this.#pending.values()) call.reject(reason);
    this.#pending.clear();
  }

  async #answer(id: Id, method: string, params: unknown) {
    try {
      const result = await this.onRequest(method, params);
      this.#write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (e) {
      const failure = e instanceof RpcFailure ? e : new RpcFailure(INTERNAL_ERROR, errorMessage(e));
      const error = failure.data === undefined ? { code: failure.code, message: failure.message } : { code: failure.code, message: failure.message, data: failure.data };
      this.#write({ jsonrpc: "2.0", id, error });
    }
  }

  #write(msg: Message) {
    if (this.#closed) return;
    // A failed write means the agent is gone; its exit closes the connection.
    try {
      void Promise.resolve(this.#send(JSON.stringify(msg))).catch(() => {});
    } catch {
      // As above.
    }
  }
}
