import { supportsOffscreenDocuments } from "@/lib/browser-runtime";
import type { RpcError } from "@/transport/types";
import { VideoError, videoError } from "./errors";
import type { VideoHost, VideoHostCommand, VideoHostEvent, VideoHostReply } from "./host-protocol";
import { VideoArtifactStore } from "./store";
import { VIDEO_HOST_PORT } from "./types";

class HostDisconnectedError extends Error {}

/** One connection per offscreen lifetime, shared by control messages and frames. */
export class BrowserVideoHost implements VideoHost {
  private port?: chrome.runtime.Port;
  private lifecycle = Promise.resolve();
  private requests = 0;
  private readonly pending = new Map<
    string,
    (reply: VideoHostReply, disconnected?: boolean) => void
  >();

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(operation);
    this.lifecycle = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async ensure(create = true): Promise<boolean> {
    if (this.port) return true;
    if (!(await chrome.offscreen.hasDocument())) {
      if (!create) return false;
      await chrome.offscreen.createDocument({
        url: "video-offscreen.html",
        reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
        justification: "Encode task videos in a worker and stream MP4 files to browser storage",
      });
    }
    const port = chrome.runtime.connect({ name: VIDEO_HOST_PORT });
    this.port = port;
    port.onMessage.addListener((reply: VideoHostReply) => {
      if (this.port === port) this.pending.get(reply.id)?.(reply);
    });
    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = undefined;
      for (const [id, respond] of this.pending) respond({ id }, true);
    });
    return true;
  }

  /** A native-clock probe shares this document without interrupting an encoder
   * or allowing video cleanup to close it while the debugger is attached. */
  async withDocument<T>(operation: () => Promise<T>): Promise<T> {
    await this.serialize(async () => {
      await this.ensure();
      this.requests++;
    });
    try {
      return await operation();
    } finally {
      this.requests--;
      void this.closeWhenIdle().catch(() => {});
    }
  }

  async request<T>(command: VideoHostCommand): Promise<T> {
    await this.serialize(async () => {
      await this.ensure();
      this.requests++;
    });
    try {
      try {
        return await this.send<T>(command);
      } catch (error) {
        // A closed document's disconnect event may arrive after the next request.
        // Only idempotent cleanup/recovery commands can safely cross that race.
        if (
          !(error instanceof HostDisconnectedError) ||
          !["stop", "recover", "idle"].includes(command.action)
        )
          throw error;
        await this.serialize(() => this.ensure());
        return await this.send<T>(command);
      }
    } finally {
      this.requests--;
      if (["stop", "recover", "revoke_url"].includes(command.action))
        void this.closeWhenIdle().catch(() => {});
    }
  }

  private send<T>(command: VideoHostCommand): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new VideoError({ code: "timeout", message: "Video encoder did not respond" }));
      }, 30_000);
      this.pending.set(id, (reply, disconnected) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (disconnected) reject(new HostDisconnectedError("Video encoder disconnected"));
        else if (reply.error) reject(new VideoError(reply.error));
        else resolve(reply.result as T);
      });
      try {
        if (!this.port) throw new Error("Video encoder disconnected");
        this.port.postMessage({ id, command });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async closeWhenIdle(): Promise<void> {
    await this.serialize(async () => {
      if (this.requests || !(await this.ensure(false))) return;
      if (await this.send<boolean>({ action: "idle" })) {
        const port = this.port;
        await chrome.offscreen.closeDocument();
        // A later caller reconnects; the previous port cannot invalidate it.
        if (this.port === port) this.port = undefined;
        port?.disconnect();
      }
    });
  }
}

/**
 * Firefox MV3 event-page video host (P-04): Firefox has no `offscreen` API,
 * but its background event page already has a full DOM and can host the
 * encoder worker and object URLs directly.
 */
export class EventPageVideoHost implements VideoHost {
  private readonly pending = new Map<string, (reply: VideoHostReply) => void>();
  private readonly urls = new Set<string>();
  private readonly listeners = new Set<(event: VideoHostEvent) => void>();
  private readonly store = new VideoArtifactStore();
  private worker?: Worker;
  private activeId?: string;

  onEvent(listener: (event: VideoHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitEvent(event: VideoHostEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual listener errors.
      }
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const next = new Worker(new URL("./encoder.worker.ts", import.meta.url), { type: "module" });
    next.addEventListener("message", (event) => {
      if (next !== this.worker) return;
      if (event.data?.event === "finished") {
        this.activeId = undefined;
        this.emitEvent({ recording_id: event.data.recording_id });
        return;
      }
      const callback = this.pending.get(event.data.id);
      this.pending.delete(event.data.id);
      callback?.(event.data);
    });
    next.addEventListener("error", () => {
      if (next === this.worker) this.resetWorker();
    });
    this.worker = next;
    return next;
  }

  private resetWorker(
    error: RpcError = { code: "cdp_failed", message: "Video worker stopped unexpectedly" },
  ): void {
    this.worker?.terminate();
    this.worker = undefined;
    for (const [id, respond] of this.pending) respond({ id, error });
    this.pending.clear();
    if (this.activeId) {
      const failedId = this.activeId;
      this.activeId = undefined;
      const recovered = this.ensureWorker();
      recovered.postMessage({
        id: crypto.randomUUID(),
        command: { action: "recover", recording_id: failedId, reason: "encoding_failed" },
      });
      this.emitEvent({ recording_id: failedId, failed: true });
    }
  }

  async withDocument<T>(operation: () => Promise<T>): Promise<T> {
    return operation();
  }

  async request<T>(command: VideoHostCommand): Promise<T> {
    try {
      if (command.action === "download_url") {
        const value = await this.store.get(command.recording_id);
        if (value?.state !== "ready") throw new Error("Video is not ready to save");
        const url = URL.createObjectURL(await this.store.file(command.recording_id));
        this.urls.add(url);
        return url as T;
      }
      if (command.action === "revoke_url") {
        if (this.urls.delete(command.url)) URL.revokeObjectURL(command.url);
        return undefined as T;
      }
      if (command.action === "idle" && this.urls.size > 0) return false as T;
      const isStart = command.action === "start";
      if (isStart) this.activeId = command.recording.recording_id;
      const worker = this.ensureWorker();
      const id = crypto.randomUUID();
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          this.resetWorker({ code: "timeout", message: "Video worker did not respond within 29s" });
          reject(new VideoError({ code: "timeout", message: "Video worker did not respond" }));
        }, 29_000);
        this.pending.set(id, (reply) => {
          clearTimeout(timer);
          if (reply.error) {
            if (isStart && this.activeId === command.recording.recording_id) {
              this.activeId = undefined;
            }
            reject(new VideoError(reply.error));
          } else {
            resolve(reply.result as T);
          }
        });
        try {
          worker.postMessage({ id, command });
        } catch (postError) {
          clearTimeout(timer);
          this.pending.delete(id);
          if (isStart && this.activeId === command.recording.recording_id) {
            this.activeId = undefined;
          }
          reject(postError);
        }
      });
    } catch (error) {
      throw new VideoError(videoError(error));
    } finally {
      if (["stop", "recover", "revoke_url"].includes(command.action)) {
        void this.closeWhenIdle().catch(() => {});
      }
    }
  }

  async closeWhenIdle(): Promise<void> {
    if (this.urls.size > 0 || this.pending.size > 0 || this.activeId) return;
    this.worker?.terminate();
    this.worker = undefined;
  }
}

/** Lazy host dispatcher: uses offscreen document on Chromium and direct event-page worker on Firefox. */
class AdaptiveVideoHost implements VideoHost {
  private readonly chromium = new BrowserVideoHost();
  private readonly firefox = new EventPageVideoHost();

  private delegate(): BrowserVideoHost | EventPageVideoHost {
    return supportsOffscreenDocuments() ? this.chromium : this.firefox;
  }

  withDocument<T>(operation: () => Promise<T>): Promise<T> {
    return this.delegate().withDocument(operation);
  }

  request<T>(command: VideoHostCommand): Promise<T> {
    return this.delegate().request(command);
  }

  closeWhenIdle(): Promise<void> {
    return this.delegate().closeWhenIdle();
  }

  onEvent(listener: (event: VideoHostEvent) => void): () => void {
    return this.firefox.onEvent(listener);
  }
}

/** All background consumers must share the video host's lifetime. */
export const browserVideoHost = new AdaptiveVideoHost();
