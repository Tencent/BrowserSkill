import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CdpRunner } from "@/tools/shared";
import { InputRequests } from "./input-requests";

type Listener = Parameters<CdpRunner["onEvent"]>[1];

describe("InputRequests", () => {
  const listeners = new Set<Listener>();
  const slow = new Map<string, number>();
  const cdp = {
    onEvent(_tabId: number, listener: Listener) {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
  };
  const emit = (method: string, params: object) => {
    for (const listener of listeners)
      listener({ tabId: 7, targetKey: "root", isRootTarget: true }, method, params);
  };
  let id = 0;
  /** Starts a request now and finishes it after `ms`; it stays open without `ms`. */
  const request = (ms?: number, type = "Fetch", url = "http://site.test/api?page=1") => {
    const requestId = String(++id);
    emit("Network.requestWillBeSent", { requestId, type, request: { url } });
    if (ms !== undefined) setTimeout(() => emit("Network.loadingFinished", { requestId }), ms);
  };
  const act = (during = () => {}, previous?: InputRequests) => {
    const requests = new InputRequests(cdp, 7, slow, previous);
    during();
    requests.end();
    return requests;
  };
  const waited = async (requests: InputRequests, limit = 8_000) => {
    const start = Date.now();
    const settled = requests.settle(limit, new AbortController().signal).then(() => Date.now());
    await vi.advanceTimersByTimeAsync(20_000);
    return (await settled) - start;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    slow.clear();
  });
  afterEach(() => vi.useRealTimers());

  it("waits until the response has arrived and rendered", async () => {
    const ms = await waited(act(() => request(800)));
    expect(ms).toBeGreaterThanOrEqual(900);
    expect(ms).toBeLessThan(950);
  });

  it("follows a request that the first response starts", async () => {
    const requests = act(() => {
      request(300);
      setTimeout(() => request(400), 350);
    });
    expect(await waited(requests)).toBeGreaterThanOrEqual(850);
  });

  it("only waits for the start window when nothing was requested", async () => {
    expect(await waited(act())).toBeLessThanOrEqual(120);
    const earlier = act();
    await vi.advanceTimersByTimeAsync(120);
    expect(await waited(earlier)).toBe(0);
  });

  it("ignores requests that do not decide the content", async () => {
    const requests = act(() => {
      request(undefined, "Image");
      request(undefined, "Ping");
      request(undefined, "EventSource");
    });
    expect(await waited(requests)).toBeLessThanOrEqual(120);
  });

  it("ignores requests that start after the window", async () => {
    const requests = act();
    setTimeout(() => request(1_000), 150);
    expect(await waited(requests)).toBeLessThanOrEqual(120);
  });

  it("stops at the limit, and ignores an address that is slow twice in a row", async () => {
    for (let round = 0; round < 2; round++) {
      const ms = await waited(act(() => request()));
      expect(ms).toBeGreaterThanOrEqual(2_000);
      expect(ms).toBeLessThanOrEqual(2_020);
    }
    expect(await waited(act(() => request()))).toBeLessThanOrEqual(120);
  });

  it("keeps waiting for an address that is only slow now and then", async () => {
    for (const ms of [undefined, 300, undefined, 300]) await waited(act(() => request(ms)));
    expect(await waited(act(() => request(800)))).toBeGreaterThanOrEqual(900);
  });

  it("learns polling that never goes quiet between short requests", async () => {
    const polling = setInterval(() => request(0), 60);
    await vi.advanceTimersByTimeAsync(200);
    for (let round = 0; round < 2; round++) expect(await waited(act())).toBeLessThanOrEqual(2_020);
    expect(await waited(act())).toBeLessThanOrEqual(120);
    clearInterval(polling);
  });

  it("never exceeds the caller's own limit", async () => {
    expect(
      await waited(
        act(() => request()),
        500,
      ),
    ).toBeLessThanOrEqual(520);
  });

  it("keeps waiting for an earlier action in the same chain", async () => {
    const first = act(() => request(700));
    expect(await waited(act(undefined, first))).toBeGreaterThanOrEqual(800);
    expect(listeners.size).toBe(0);
  });

  it("follows a slow navigation to the new page's own requests", async () => {
    const requests = act(() => {
      request(undefined, "Fetch", "http://site.test/old");
      const requestId = "navigation";
      const url = "http://site.test/list";
      emit("Network.requestWillBeSent", { requestId, type: "Document", request: { url } });
    });
    await vi.advanceTimersByTimeAsync(3_000);
    emit("Page.frameNavigated", { frame: { id: "main" } });
    emit("Network.loadingFinished", { requestId: "navigation" });
    request(600);
    const ms = await waited(requests);
    expect(ms).toBeGreaterThanOrEqual(700);
    expect(ms).toBeLessThan(750);
  });

  it("releases its subscription as soon as the page is quiet", async () => {
    act();
    await vi.advanceTimersByTimeAsync(120);
    expect(listeners.size).toBe(0);
    act(() => request(300));
    await vi.advanceTimersByTimeAsync(420);
    expect(listeners.size).toBe(0);
  });

  it("releases its subscription without a sync", async () => {
    act(() => request());
    act(() => request(undefined, "Document"));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(listeners.size).toBe(0);
  });
});
