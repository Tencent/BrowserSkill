import type { ConnectionStateHandler, Disposable, FrameHandler, Transport } from "./transport";
import type { ConnectionState, ProtocolFrame } from "./types";
import { isProtocolFrame } from "./types";

const DEFAULT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 5_000;
// A socket can sit in CONNECTING forever when the daemon never finishes the
// HTTP upgrade (sleep/wake, half-open proxy). Without a bound the transport
// stays "connecting", callers skip reconnects, and the extension is silent.
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export type WebSocketFactory = (url: string) => WebSocket;

export interface ReconnectOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  /**
   * Upper bound on the physical handshake. A socket still in CONNECTING when
   * it expires is closed so the normal backoff reconnect can run.
   */
  connectTimeoutMs?: number;
}

export interface WSTransportOptions {
  url: string;
  reconnect?: ReconnectOptions;
  /**
   * Inject a fake WebSocket constructor in tests; defaults to `globalThis.WebSocket`.
   */
  webSocketFactory?: WebSocketFactory;
  authenticate?: (socket: WebSocket, signal: AbortSignal) => Promise<void> | void;
  onAuthenticationError?: () => void;
}

interface CloseLikeEvent {
  code?: number;
  reason?: string;
}

interface MessageLikeEvent {
  data: unknown;
}

/**
 * WebSocket-backed implementation of {@link Transport} (design §4.7).
 *
 * Lifecycle:
 *  - `connect()` resolves after OPEN and the optional authentication prelude.
 *  - Inbound text frames are parsed as JSON and dispatched to message handlers.
 *  - Outbound frames are JSON-serialised and sent only after authentication succeeds.
 *  - Unexpected closes trigger an exponential-backoff reconnect loop
 *    (1s, 2s, 4s, …, capped at 5s) until `disconnect()` is called.
 */
export class WSTransport implements Transport {
  private url: string;
  private readonly factory: WebSocketFactory;
  private readonly authenticate?: WSTransportOptions["authenticate"];
  private readonly onAuthenticationError?: () => void;
  private authentication: AbortController | null = null;
  private authenticationTimer: ReturnType<typeof setTimeout> | null = null;
  private authFailures = 0;
  private authBackoffUntil = 0;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly connectTimeoutMs: number;

  private socket: WebSocket | null = null;
  private currentState: ConnectionState = "disconnected";
  private explicitlyClosed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private socketGeneration = 0;
  private connectingPromise: Promise<void> | null = null;
  private resolveConnect: ((value: void) => void) | null = null;
  private rejectConnect: ((reason: Error) => void) | null = null;

  private readonly messageHandlers = new Set<FrameHandler>();
  private readonly stateHandlers = new Set<ConnectionStateHandler>();

  constructor(options: WSTransportOptions) {
    this.url = options.url;
    this.authenticate = options.authenticate;
    this.onAuthenticationError = options.onAuthenticationError;
    this.factory = options.webSocketFactory ?? ((url: string) => new WebSocket(url));
    this.initialDelayMs = options.reconnect?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.maxDelayMs = options.reconnect?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.connectTimeoutMs = options.reconnect?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  get state(): ConnectionState {
    return this.currentState;
  }

  /** Returns whether the URL changed. Does not reconnect. */
  setUrl(url: string): boolean {
    if (url === this.url) return false;
    this.url = url;
    this.resetAuthenticationBackoff();
    this.reconnectAttempt = 0;
    return true;
  }

  resetAuthenticationBackoff(): void {
    this.authBackoffUntil = 0;
    this.authFailures = 0;
  }

  connect(): Promise<void> {
    if (this.currentState === "connected") return Promise.resolve();

    if (Date.now() < this.authBackoffUntil) return Promise.reject(new Error("local_auth_backoff"));
    this.explicitlyClosed = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.connectingPromise) {
      // A previous physical attempt closed before reaching OPEN. Keep the
      // original caller's promise, but start the next socket generation.
      const pending = this.connectingPromise;
      if (!this.socket) this.openSocket();
      return pending;
    }

    this.connectingPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
    const pending = this.connectingPromise;
    this.openSocket();
    return pending;
  }

  async disconnect(): Promise<void> {
    this.explicitlyClosed = true;
    this.resetAuthenticationBackoff();
    this.clearConnectTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.endAuthentication();
    this.socket = null;
    this.socketGeneration += 1;
    if (socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    // A state listener can synchronously start a replacement connection.
    // Settle only the interrupted attempt before notifying it.
    const reject = this.rejectConnect;
    this.connectingPromise = null;
    this.resolveConnect = null;
    this.rejectConnect = null;
    reject?.(new Error("[WSTransport] disconnect during connect"));
    this.setState("disconnected");
  }

  send(msg: ProtocolFrame): void {
    if (
      this.currentState !== "connected" ||
      !this.socket ||
      this.socket.readyState !== 1 /* OPEN */
    ) {
      throw new Error("[WSTransport] cannot send while not connected");
    }
    const text = JSON.stringify(msg);
    // Page text is cut by UTF-16 units, so a split emoji can leave a lone
    // surrogate. The daemon's serde_json rejects it and drops the whole frame.
    // JSON.stringify emits `\udXXX` only for lone surrogates (or literal backslash-u text).
    this.socket.send(/\\u[dD][89a-fA-F]/.test(text) ? JSON.stringify(msg, wellFormed) : text);
  }

  onMessage(handler: FrameHandler): Disposable {
    this.messageHandlers.add(handler);
    return {
      dispose: () => {
        this.messageHandlers.delete(handler);
      },
    };
  }

  onConnectionStateChange(handler: ConnectionStateHandler): Disposable {
    this.stateHandlers.add(handler);
    return {
      dispose: () => {
        this.stateHandlers.delete(handler);
      },
    };
  }

  private openSocket(): void {
    let socket: WebSocket;
    try {
      socket = this.factory(this.url);
    } catch (err) {
      // A rejected configuration never enters the connecting state. Settle
      // the pending attempt so callers can report it and retry after recovery.
      const reject = this.rejectConnect;
      this.connectingPromise = null;
      this.resolveConnect = null;
      this.rejectConnect = null;
      reject?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const generation = ++this.socketGeneration;
    this.socket = socket;
    this.startConnectTimer(socket, generation);

    socket.addEventListener("open", () => {
      if (!this.isCurrentSocket(socket, generation)) return;
      this.clearConnectTimer();
      const connected = () => {
        if (!this.isCurrentSocket(socket, generation)) return;
        if (socket.readyState !== 1) {
          this.endAuthentication();
          this.handleClose(socket, generation, {});
          return;
        }
        this.endAuthentication();
        this.resetAuthenticationBackoff();
        this.reconnectAttempt = 0;
        const resolve = this.resolveConnect;
        this.resolveConnect = null;
        this.rejectConnect = null;
        this.connectingPromise = null;
        resolve?.();
        this.setState("connected");
      };
      const failed = (error: unknown) => {
        if (!this.isCurrentSocket(socket, generation)) return;
        this.onAuthenticationError?.();
        this.authBackoffUntil = Date.now() + Math.min(30_000 * 2 ** this.authFailures++, 300_000);
        this.endAuthentication();
        const reject = this.rejectConnect;
        this.resolveConnect = null;
        this.rejectConnect = null;
        this.connectingPromise = null;
        reject?.(error instanceof Error ? error : new Error("Local authentication failed"));
        socket.close();
        this.handleClose(socket, generation, {});
      };
      if (!this.authenticate) {
        connected();
        return;
      }
      const abort = new AbortController();
      this.authentication = abort;
      this.authenticationTimer = setTimeout(
        () => failed(new Error("Local authentication timed out")),
        5_000,
      );
      try {
        Promise.resolve(this.authenticate(socket, abort.signal)).then(connected, failed);
      } catch (error) {
        failed(error);
      }
    });

    socket.addEventListener("message", (ev: MessageEvent) => {
      if (!this.isCurrentSocket(socket, generation) || this.currentState !== "connected") return;
      this.handleInbound((ev as unknown as MessageLikeEvent).data);
    });

    socket.addEventListener("close", (ev: Event) => {
      this.handleClose(socket, generation, ev as unknown as CloseLikeEvent);
    });

    socket.addEventListener("error", () => {
      // The 'close' handler always fires after 'error' in browsers, so we
      // just record the error and let close drive reconnect logic.
    });
    // Listeners may immediately disable the connection. Publish it only once
    // disconnect() can retire the socket and its timer.
    this.setState("connecting");
  }

  private handleInbound(data: unknown): void {
    if (typeof data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    // No authentication frame is a business message, including a second final.
    if (
      parsed &&
      typeof parsed === "object" &&
      "type" in parsed &&
      typeof parsed.type === "string" &&
      parsed.type.startsWith("local.auth.")
    ) {
      this.onAuthenticationError?.();
      this.authFailures += 1;
      this.authBackoffUntil = Date.now() + 30_000;
      this.socket?.close();
      return;
    }
    if (!isProtocolFrame(parsed)) return;
    for (const h of this.messageHandlers) {
      try {
        h(parsed);
      } catch (err) {
        console.error("[WSTransport] message handler threw", err);
      }
    }
  }

  private handleClose(socket: WebSocket, generation: number, _ev: CloseLikeEvent): void {
    if (!this.isCurrentSocket(socket, generation)) return;
    this.clearConnectTimer();
    // Let the authenticator observe close and settle its failure before
    // reconnecting. Its total timeout bounds an unresponsive hook.
    if (this.authentication) return;
    this.endAuthentication();
    this.socket = null;
    if (this.explicitlyClosed) {
      this.setState("disconnected");
      return;
    }
    this.setState("disconnected");
    if (generation === this.socketGeneration) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.max(
      this.authBackoffUntil - Date.now(),
      Math.min(this.initialDelayMs * 2 ** this.reconnectAttempt, this.maxDelayMs),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.explicitlyClosed) return;
      void this.connect().catch((err) => {
        console.debug("[WSTransport] reconnect attempt failed", err);
      });
    }, delay);
  }

  private startConnectTimer(socket: WebSocket, generation: number): void {
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (!this.isCurrentSocket(socket, generation)) return;
      if (socket.readyState === 1 /* OPEN */) return;
      // Still CONNECTING (or already CLOSING): drop the socket and let the
      // regular close path schedule the next attempt.
      try {
        socket.close();
      } catch {
        // ignore
      }
      this.handleClose(socket, generation, {});
    }, this.connectTimeoutMs);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private endAuthentication(): void {
    this.authentication?.abort();
    this.authentication = null;
    if (this.authenticationTimer) clearTimeout(this.authenticationTimer);
    this.authenticationTimer = null;
  }

  private isCurrentSocket(socket: WebSocket, generation: number): boolean {
    return this.socket === socket && this.socketGeneration === generation;
  }

  private setState(next: ConnectionState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    for (const h of this.stateHandlers) {
      try {
        h(next);
      } catch (err) {
        console.error("[WSTransport] state handler threw", err);
      }
    }
  }
}

function wellFormed(_key: string, value: unknown): unknown {
  return typeof value === "string" ? value.toWellFormed() : value;
}
