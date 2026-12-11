import { describe, expect, it, vi } from "vitest";
import { captureBrowserDownload, type DownloadsApi } from "../download-capture";
import { type CdpRunner, createStubCdpRunner } from "../shared";

describe("download trigger effect state", () => {
  it.each(["returned", "thrown"])("distinguishes pre/post-dispatch %s failures", async (kind) => {
    for (const dispatched of [false, true]) {
      const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
      const downloads: DownloadsApi = {
        onCreated: event(),
        onChanged: event(),
        onDeterminingFilename: event(),
        search: vi.fn(async () => []),
        cancel: vi.fn(async () => {}),
        removeFile: vi.fn(async () => {}),
      };
      const cdp: CdpRunner = createStubCdpRunner({
        send: vi.fn(),
        onEvent: () => ({ dispose: vi.fn() }),
      });
      const result = await captureBrowserDownload({
        cdp,
        downloads,
        handle: { tabId: 4, frameId: "", loaderId: "" },
        browserRelativeDir: "BrowserSkill/effect",
        timeoutMs: 1_000,
        trigger: async (markDispatched) => {
          if (dispatched) markDispatched();
          if (kind === "thrown") throw new Error("trigger failed");
          return { code: "cancelled", message: "click aborted", data: { effect_state: "none" } };
        },
      });
      expect(result).toMatchObject({ data: { effect_state: dispatched ? "unknown" : "none" } });
      expect(downloads.cancel).not.toHaveBeenCalled();
      expect(downloads.removeFile).not.toHaveBeenCalled();
    }
  });

  it("reroutes Firefox HTTP downloads without onDeterminingFilename into browserRelativeDir", async () => {
    const createdListeners = new Set<(item: chrome.downloads.DownloadItem) => void>();
    const changedListeners = new Set<(delta: chrome.downloads.DownloadDelta) => void>();
    const items = new Map<number, chrome.downloads.DownloadItem>();
    let nextId = 200;

    const downloads: DownloadsApi = {
      onCreated: {
        addListener: (fn) => createdListeners.add(fn),
        removeListener: (fn) => createdListeners.delete(fn),
      },
      onChanged: {
        addListener: (fn) => changedListeners.add(fn),
        removeListener: (fn) => changedListeners.delete(fn),
      },
      // Firefox has no onDeterminingFilename event.
      onDeterminingFilename: undefined,
      download: vi.fn(async (opts) => {
        const id = ++nextId;
        const routed: chrome.downloads.DownloadItem = {
          id,
          url: opts.url,
          finalUrl: opts.url,
          filename: `/Users/test/Downloads/${opts.filename}`,
          state: "complete",
          fileSize: 42,
          totalBytes: 42,
          bytesReceived: 42,
          mime: "text/csv",
          danger: "safe",
        } as chrome.downloads.DownloadItem;
        items.set(id, routed);
        queueMicrotask(() => {
          for (const fn of createdListeners) fn(routed);
        });
        return id;
      }),
      search: vi.fn(async (q) => (q.id !== undefined && items.has(q.id) ? [items.get(q.id)!] : [])),
      cancel: vi.fn(async () => {}),
      removeFile: vi.fn(async () => {}),
    };

    const cdp: CdpRunner = createStubCdpRunner({
      send: vi.fn(),
      onEvent: () => ({ dispose: vi.fn() }),
    });

    const result = await captureBrowserDownload({
      cdp,
      downloads,
      handle: { tabId: 7, frameId: "", loaderId: "" },
      browserRelativeDir: "BrowserSkill/tr_ff_1",
      timeoutMs: 2_000,
      trigger: async (markDispatched) => {
        markDispatched();
        const orig: chrome.downloads.DownloadItem = {
          id: 99,
          url: "http://127.0.0.1:57492/download",
          finalUrl: "http://127.0.0.1:57492/download",
          filename: "/Users/test/Downloads/report.csv",
          state: "in_progress",
          fileSize: -1,
          totalBytes: 42,
          bytesReceived: 0,
          mime: "text/csv",
          danger: "safe",
        } as chrome.downloads.DownloadItem;
        items.set(99, orig);
        for (const fn of createdListeners) fn(orig);
        return { tab_id: 7, used_selector: "#download", x: 10, y: 10 };
      },
    });

    expect("item" in result).toBe(true);
    if ("item" in result) {
      expect(result.item.filename).toBe("/Users/test/Downloads/BrowserSkill/tr_ff_1/report.csv");
    }
    expect(downloads.download).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "http://127.0.0.1:57492/download",
        filename: "BrowserSkill/tr_ff_1/report.csv",
        conflictAction: "overwrite",
        saveAs: false,
      }),
    );
    expect(downloads.cancel).toHaveBeenCalledWith(99);
  });

  it("reads page blob: URLs via Page.readBlobUrl when Firefox lacks onDeterminingFilename", async () => {
    const createdListeners = new Set<(item: chrome.downloads.DownloadItem) => void>();
    const items = new Map<number, chrome.downloads.DownloadItem>();
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:moz-extension://ext/abc");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    try {
      const downloads: DownloadsApi = {
        onCreated: {
          addListener: (fn) => createdListeners.add(fn),
          removeListener: (fn) => createdListeners.delete(fn),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        onDeterminingFilename: undefined,
        download: vi.fn(async (opts) => {
          const routed = {
            id: 301,
            url: opts.url,
            finalUrl: opts.url,
            filename: `/Users/test/Downloads/${opts.filename}`,
            state: "complete",
            fileSize: 12,
            totalBytes: 12,
            bytesReceived: 12,
            mime: "text/plain",
            danger: "safe",
          } as chrome.downloads.DownloadItem;
          items.set(301, routed);
          return 301;
        }),
        search: vi.fn(async (q) =>
          q.id !== undefined && items.has(q.id) ? [items.get(q.id)!] : [],
        ),
        cancel: vi.fn(async () => {}),
        removeFile: vi.fn(async () => {}),
      };

      const send = vi.fn(async (_tabId: number, method: string) => {
        if (method === "Page.readBlobUrl") {
          return { bytesBase64: btoa("hello world!"), mimeType: "text/plain", byteLength: 12 };
        }
        return {};
      });
      const cdp: CdpRunner = createStubCdpRunner({
        send: send as CdpRunner["send"],
        onEvent: () => ({ dispose: vi.fn() }),
      });

      const result = await captureBrowserDownload({
        cdp,
        downloads,
        handle: { tabId: 7, frameId: "", loaderId: "" },
        browserRelativeDir: "BrowserSkill/tr_ff_blob",
        timeoutMs: 2_000,
        trigger: async (markDispatched) => {
          markDispatched();
          const orig = {
            id: 100,
            url: "blob:http://127.0.0.1:57492/1234",
            finalUrl: "blob:http://127.0.0.1:57492/1234",
            filename: "/Users/test/Downloads/blob.txt",
            state: "in_progress",
            fileSize: -1,
            totalBytes: -1,
            bytesReceived: 0,
            mime: "text/plain",
            danger: "safe",
          } as chrome.downloads.DownloadItem;
          items.set(100, orig);
          for (const fn of createdListeners) fn(orig);
          return { tab_id: 7, used_selector: "#blob-download", x: 10, y: 10 };
        },
      });

      expect("item" in result).toBe(true);
      expect(send).toHaveBeenCalledWith(
        7,
        "Page.readBlobUrl",
        expect.objectContaining({ url: "blob:http://127.0.0.1:57492/1234" }),
      );
      expect(downloads.download).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "blob:moz-extension://ext/abc",
          filename: "BrowserSkill/tr_ff_blob/blob.txt",
        }),
      );
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:moz-extension://ext/abc");
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });
});
