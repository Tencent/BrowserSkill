import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InteractionPreferenceStore } from "@/lib/interaction-preferences";
import {
  __resetPendingBorrowDecisionsForTest,
  __resetPendingBorrowNotificationsForTest,
  attachBorrowNotificationButtonHandler,
  attachBorrowNotificationClickHandler,
  BACKGROUND_TIMEOUT_MS,
  BORROW_NOTIFICATION_PREFIX,
  type ChromeNotificationsForBorrow,
  type ChromeTabsForBorrow,
  type ChromeWindowsForBorrow,
  CONFIRMATION_TIMEOUT_MS,
  isInjectableContentScriptUrl,
  PROGRESS_TRANSITION_MS,
  requestBorrowConfirmation,
} from "../borrow-confirmation";

function makeTabsMock(): ChromeTabsForBorrow & {
  get: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
} {
  return {
    get: vi.fn(),
    sendMessage: vi.fn(),
  } as never;
}

function makeWindowsMock(): ChromeWindowsForBorrow & {
  getLastFocused: ReturnType<typeof vi.fn>;
  getAll: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
} {
  return {
    getLastFocused: vi.fn(),
    getAll: vi.fn(async () => []),
    update: vi.fn(async () => undefined as unknown as chrome.windows.Window),
  } as never;
}

function makeNotificationsMock(): ChromeNotificationsForBorrow & {
  create: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
} {
  return {
    create: vi.fn(async (id: string) => id),
    clear: vi.fn(async () => true),
  } as never;
}

/** Helper that builds a `chrome.windows.Window`-shaped object with one active tab. */
function userWindowWithActiveTab(opts: {
  windowId: number;
  tabId: number;
  url?: string;
  title?: string;
}): chrome.windows.Window {
  return {
    id: opts.windowId,
    focused: true,
    incognito: false,
    alwaysOnTop: false,
    type: "normal",
    state: "normal",
    tabs: [
      {
        id: opts.tabId,
        index: 0,
        windowId: opts.windowId,
        active: true,
        highlighted: true,
        pinned: false,
        url: opts.url ?? "https://example.com/",
        title: opts.title ?? "Example",
      } as unknown as chrome.tabs.Tab,
    ],
  } as unknown as chrome.windows.Window;
}

describe("requestBorrowConfirmation", () => {
  let tabs: ReturnType<typeof makeTabsMock>;
  let windows: ReturnType<typeof makeWindowsMock>;
  let notifications: ReturnType<typeof makeNotificationsMock>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    __resetPendingBorrowNotificationsForTest();
    __resetPendingBorrowDecisionsForTest();
    tabs = makeTabsMock();
    windows = makeWindowsMock();
    notifications = makeNotificationsMock();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ])("enabled confirmation waits for allow=%s, including after a read failure=%s", async (allowed, readFailed) => {
    const preferences = new InteractionPreferenceStore();
    const ready = vi.spyOn(preferences, "ready").mockResolvedValue();
    if (readFailed) ready.mockRejectedValue(new Error("storage unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await preferences.readyOrFallback();
    windows.getLastFocused.mockResolvedValue(userWindowWithActiveTab({ windowId: 10, tabId: 42 }));
    let respond!: (value: unknown) => void;
    tabs.sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          respond = resolve;
        }),
    );
    let settled = false;
    const unsubscribe = vi.fn();
    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
      autoAllow: {
        get: () => !preferences.get().confirmTabBorrow,
        subscribe: () => unsubscribe,
      },
    }).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    expect(notifications.create).toHaveBeenCalledOnce();
    expect(windows.update).toHaveBeenCalledWith(10, { focused: true });
    respond({ type: "borrow-response", allowed });
    if (allowed) expect(await pending).toBe(true);
    else
      expect(await pending).toMatchObject({ code: "cancelled", data: { reason: "user_denied" } });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("reports unavailable UI immediately when neither content nor notifications can show confirmation", async () => {
    windows.getLastFocused.mockResolvedValue(userWindowWithActiveTab({ windowId: 10, tabId: 42 }));
    tabs.sendMessage.mockRejectedValue(new Error("No content listener"));
    notifications.create.mockRejectedValue(new Error("Notifications unavailable"));
    expect(
      await requestBorrowConfirmation(42, { deps: { tabs, windows, notifications } }),
    ).toMatchObject({ data: { reason: "confirmation_ui_unavailable" } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still accepts consent at 45 seconds", async () => {
    windows.getLastFocused.mockResolvedValue(userWindowWithActiveTab({ windowId: 10, tabId: 42 }));
    let decide!: (value: unknown) => void;
    tabs.sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          decide = resolve;
        }),
    );
    const pending = requestBorrowConfirmation(42, { deps: { tabs, windows, notifications } });
    await vi.advanceTimersByTimeAsync(45_000);
    decide({ type: "borrow-response", allowed: true });
    expect(await pending).toBe(true);
  });

  it("auto-allows without querying windows, focusing, notifying or messaging", async () => {
    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
      autoAllow: { get: () => true, subscribe: vi.fn() },
    });
    expect(await pending).toBe(true);
    expect(tabs.get).not.toHaveBeenCalled();
    expect(tabs.sendMessage).not.toHaveBeenCalled();
    expect(windows.getLastFocused).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it("finishes and dismisses the visible prompt when the saved policy disables confirmation", async () => {
    windows.getLastFocused.mockResolvedValue(userWindowWithActiveTab({ windowId: 10, tabId: 42 }));
    tabs.sendMessage.mockImplementationOnce(() => new Promise(() => {}));
    let autoAllow = false;
    let changed!: () => void;
    const unsubscribe = vi.fn();
    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
      autoAllow: {
        get: () => autoAllow,
        subscribe: (listener) => {
          changed = listener;
          return unsubscribe;
        },
      },
    });
    await vi.advanceTimersByTimeAsync(1);
    autoAllow = true;
    changed();
    expect(await pending).toBe(true);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(tabs.sendMessage).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ type: "borrow-cancel" }),
    );
    expect(notifications.clear).toHaveBeenCalled();
  });

  it("a notification Allow dismisses a successfully displayed page prompt too", async () => {
    windows.getLastFocused.mockResolvedValue(userWindowWithActiveTab({ windowId: 10, tabId: 42 }));
    tabs.sendMessage.mockImplementationOnce(() => new Promise(() => {}));
    let onButton!: (id: string, index: number) => void;
    attachBorrowNotificationButtonHandler({
      onButtonClicked: {
        addListener: (listener: typeof onButton) => {
          onButton = listener;
        },
        removeListener: vi.fn(),
      } as never,
    });
    const pending = requestBorrowConfirmation(42, { deps: { tabs, windows, notifications } });
    await vi.advanceTimersByTimeAsync(1);
    onButton(notifications.create.mock.calls[0][0], 0);
    expect(await pending).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ type: "borrow-cancel" }),
    );
  });

  it("sends confirmation to the visible active tab when borrow target is inactive", async () => {
    tabs.get.mockResolvedValueOnce({
      id: 42,
      windowId: 300,
      title: "Hidden Window Tab",
      active: true,
    });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 999, tabId: 7, url: "https://news.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();
    const allowed = await pending;

    expect(allowed).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    const [messageTabId, message] = tabs.sendMessage.mock.calls[0] as [
      number,
      { tabId: number; isActiveTab: boolean; requestId: string; timeoutMs: number },
    ];
    expect(messageTabId).toBe(7);
    expect(message.tabId).toBe(42);
    expect(message.isActiveTab).toBe(false);
    expect(message.timeoutMs).toBe(CONFIRMATION_TIMEOUT_MS);
    expect(typeof message.requestId).toBe("string");
    expect(message.requestId.length).toBeGreaterThan(0);
  });

  it("proactively focuses the user window before sending the overlay message", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 77, tabId: 7, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();
    await pending;

    expect(windows.update).toHaveBeenCalledWith(77, { focused: true });
  });

  it("still proceeds when proactive window focus fails", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 77, tabId: 7, url: "https://app.example/" }),
    );
    windows.update.mockRejectedValueOnce(new Error("window gone"));
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();

    expect(await pending).toBe(true);
  });

  it("sends confirmation to the borrow target when it is the active tab", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Active Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 11, tabId: 42, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();

    expect(await pending).toBe(true);
    const [messageTabId, message] = tabs.sendMessage.mock.calls[0] as [
      number,
      { isActiveTab: boolean },
    ];
    expect(messageTabId).toBe(42);
    expect(message.isActiveTab).toBe(true);
  });

  it("returns user_denied when the user explicitly denies", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 11, tabId: 42, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: false });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ data: { reason: "user_denied" } });
  });

  it("denies malformed or missing confirmation responses", async () => {
    tabs.get.mockResolvedValue({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValue(
      userWindowWithActiveTab({ windowId: 11, tabId: 42, url: "https://app.example/" }),
    );

    for (const response of [undefined, {}, { allowed: true }, { type: "borrow-response" }]) {
      tabs.sendMessage.mockResolvedValueOnce(response);
      const pending = requestBorrowConfirmation(42, {
        deps: { tabs, windows, notifications },
      });
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({ data: { reason: "confirmation_ui_unavailable" } });
    }
  });

  it("skips the Agent Window when it is lastFocusedWindow and falls back to a real user window", async () => {
    tabs.get.mockResolvedValueOnce({
      id: 42,
      windowId: 300,
      title: "User Tab Being Borrowed",
    });
    // Agent Window (id=500) was last focused — it must be ignored.
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 500, tabId: 5001, url: "about:blank" }),
    );
    // getAll returns both the Agent Window and a real user window.
    windows.getAll.mockResolvedValueOnce([
      userWindowWithActiveTab({ windowId: 500, tabId: 5001, url: "about:blank" }),
      userWindowWithActiveTab({ windowId: 600, tabId: 6001, url: "https://news.example/" }),
    ]);
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: {
        tabs,
        windows,
        notifications,
        isAgentWindowId: (id) => id === 500,
      },
    });
    await vi.runAllTimersAsync();

    expect(await pending).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    const [messageTabId] = tabs.sendMessage.mock.calls[0] as [number];
    // Must NOT pick 5001 (Agent Window's about:blank tab).
    expect(messageTabId).toBe(6001);
  });

  it("skips windows whose active tab is on a non-injectable URL (chrome://, web store, file:)", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Some Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 11, tabId: 111, url: "chrome://settings/" }),
    );
    windows.getAll.mockResolvedValueOnce([
      userWindowWithActiveTab({ windowId: 11, tabId: 111, url: "chrome://settings/" }),
      userWindowWithActiveTab({
        windowId: 12,
        tabId: 222,
        url: "https://chromewebstore.google.com/category/extensions",
      }),
      userWindowWithActiveTab({ windowId: 14, tabId: 444, url: "file:///Users/me/page.html" }),
      userWindowWithActiveTab({ windowId: 13, tabId: 333, url: "https://docs.example/" }),
    ]);
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();

    expect(await pending).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    const [messageTabId] = tabs.sendMessage.mock.calls[0] as [number];
    expect(messageTabId).toBe(333);
  });

  it("falls through to the next candidate when sendMessage rejects for the first one", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 30, tabId: 300, url: "https://flaky.example/" }),
    );
    windows.getAll.mockResolvedValueOnce([
      userWindowWithActiveTab({ windowId: 30, tabId: 300, url: "https://flaky.example/" }),
      userWindowWithActiveTab({ windowId: 31, tabId: 301, url: "https://ok.example/" }),
    ]);
    tabs.sendMessage
      .mockRejectedValueOnce(new Error("Could not establish connection"))
      .mockResolvedValueOnce({ type: "borrow-response", allowed: false });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();

    // Allowed=false from the second candidate must propagate as a real deny:
    // sendMessage failure on candidate #1 is NOT a silent allow.
    expect(await pending).toMatchObject({ data: { reason: "user_denied" } });
    expect(tabs.sendMessage).toHaveBeenCalledTimes(3);
    expect(tabs.sendMessage.mock.calls[0]?.[0]).toBe(300);
    expect(tabs.sendMessage.mock.calls[1]?.[0]).toBe(301);
  });

  it("waits for a notification decision and denies when every UI path times out", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 40, tabId: 400, url: "https://a.example/" }),
    );
    windows.getAll.mockResolvedValueOnce([
      userWindowWithActiveTab({ windowId: 40, tabId: 400, url: "https://a.example/" }),
      userWindowWithActiveTab({ windowId: 41, tabId: 401, url: "https://b.example/" }),
    ]);
    tabs.sendMessage
      .mockRejectedValueOnce(new Error("Could not establish connection #1"))
      .mockRejectedValueOnce(new Error("Could not establish connection #2"));

    let resolved = false;
    let resolvedValue: Awaited<ReturnType<typeof requestBorrowConfirmation>> | undefined;
    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    }).then((v) => {
      resolved = true;
      resolvedValue = v;
      return v;
    });

    // Drain microtasks for sendMessage rejections + notification create.
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    // CRITICAL: previously this would already be settled(true). Now we
    // require an explicit user choice (notification button) or safe timeout.
    expect(resolved).toBe(false);

    // The background timeout must resolve the request without authorizing it.
    await vi.advanceTimersByTimeAsync(BACKGROUND_TIMEOUT_MS);
    expect(await pending).toMatchObject({ data: { reason: "confirmation_timeout" } });
    expect(resolvedValue).toMatchObject({ data: { reason: "confirmation_timeout" } });

    const exhaustedWarn = warnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("every candidate user window failed sendMessage"),
    );
    expect(exhaustedWarn).toBeDefined();
    warnSpy.mockRestore();
  });

  it("resolves true when the user clicks the notification Allow button after all candidates fail", async () => {
    const buttonListeners: Array<(notificationId: string, buttonIndex: number) => void> = [];
    const onButtonClicked = {
      addListener: (cb: (notificationId: string, buttonIndex: number) => void) =>
        buttonListeners.push(cb),
      removeListener: (cb: (notificationId: string, buttonIndex: number) => void) => {
        const i = buttonListeners.indexOf(cb);
        if (i >= 0) buttonListeners.splice(i, 1);
      },
      hasListener: () => false,
      hasListeners: () => buttonListeners.length > 0,
    } as unknown as chrome.events.Event<(notificationId: string, buttonIndex: number) => void>;
    attachBorrowNotificationButtonHandler({ onButtonClicked });

    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 50, tabId: 500, url: "https://stale.example/" }),
    );
    tabs.sendMessage.mockRejectedValueOnce(new Error("Could not establish connection"));

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });

    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalledTimes(1));
    const [notificationId] = notifications.create.mock.calls[0] as [string];

    // User clicks the Allow button (index 0).
    for (const l of buttonListeners) l(notificationId, 0);
    await vi.runAllTimersAsync();

    expect(await pending).toBe(true);
  });

  it("returns user_denied when the user clicks the notification Deny button — no fail-open", async () => {
    const buttonListeners: Array<(notificationId: string, buttonIndex: number) => void> = [];
    const onButtonClicked = {
      addListener: (cb: (notificationId: string, buttonIndex: number) => void) =>
        buttonListeners.push(cb),
      removeListener: (cb: (notificationId: string, buttonIndex: number) => void) => {
        const i = buttonListeners.indexOf(cb);
        if (i >= 0) buttonListeners.splice(i, 1);
      },
      hasListener: () => false,
      hasListeners: () => buttonListeners.length > 0,
    } as unknown as chrome.events.Event<(notificationId: string, buttonIndex: number) => void>;
    attachBorrowNotificationButtonHandler({ onButtonClicked });

    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 60, tabId: 600, url: "https://a.example/" }),
    );
    windows.getAll.mockResolvedValueOnce([
      userWindowWithActiveTab({ windowId: 60, tabId: 600, url: "https://a.example/" }),
      userWindowWithActiveTab({ windowId: 61, tabId: 601, url: "https://b.example/" }),
    ]);
    tabs.sendMessage
      .mockRejectedValueOnce(new Error("Could not establish connection #1"))
      .mockRejectedValueOnce(new Error("Could not establish connection #2"));

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });

    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalledTimes(1));
    const [notificationId] = notifications.create.mock.calls[0] as [string];

    // User clicks the Deny button (index 1).
    for (const l of buttonListeners) l(notificationId, 1);
    await vi.runAllTimersAsync();

    // CRITICAL: the user said "Deny" via the notification button. This
    // must NOT be silently flipped to allow.
    expect(await pending).toMatchObject({ data: { reason: "user_denied" } });
  });

  it("denies when no injectable user window exists at all", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Stranded Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 500, tabId: 5001, url: "about:blank" }),
    );
    windows.getAll.mockResolvedValueOnce([
      userWindowWithActiveTab({ windowId: 500, tabId: 5001, url: "about:blank" }),
    ]);

    const pending = requestBorrowConfirmation(42, {
      deps: {
        tabs,
        windows,
        notifications,
        isAgentWindowId: (id) => id === 500,
      },
    });
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({ data: { reason: "confirmation_ui_unavailable" } });
    expect(tabs.sendMessage).not.toHaveBeenCalled();
    // No notification either — there's no actionable target window.
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it("pushes a chrome notification carrying the request id and clears it on settle", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Demo" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 11, tabId: 42, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();
    await pending;

    expect(notifications.create).toHaveBeenCalledTimes(1);
    const [notificationId, options] = notifications.create.mock.calls[0] as [
      string,
      chrome.notifications.NotificationOptions<true>,
    ];
    expect(notificationId.startsWith(BORROW_NOTIFICATION_PREFIX)).toBe(true);
    expect(options.type).toBe("basic");
    expect(options.title).toMatch(/borrow/i);
    expect(options.requireInteraction).toBe(true);
    expect(notifications.clear).toHaveBeenCalledWith(notificationId);
  });

  it("notification click handler focuses the target user window", async () => {
    const listeners: Array<(id: string) => void> = [];
    const onClicked = {
      addListener: (cb: (id: string) => void) => listeners.push(cb),
      removeListener: (cb: (id: string) => void) => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
      hasListener: () => false,
      hasListeners: () => listeners.length > 0,
    } as unknown as chrome.events.Event<(notificationId: string) => void>;

    attachBorrowNotificationClickHandler({
      onClicked,
      windows,
      notifications,
    });

    tabs.get.mockResolvedValueOnce({ id: 42, title: "Borrow Target" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 77, tabId: 4242, url: "https://docs.example/" }),
    );
    // Keep sendMessage pending so the request stays live while we click.
    // A second call may arrive if the background timeout dismisses the overlay.
    let resolveSend: (v: { type: string; allowed: boolean }) => void = () => undefined;
    tabs.sendMessage.mockImplementationOnce(
      () => new Promise((res) => (resolveSend = res as never)),
    );
    tabs.sendMessage.mockResolvedValue(undefined);

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalledTimes(1));
    const [notificationId] = notifications.create.mock.calls[0] as [string];

    // Simulate user clicking the OS notification.
    for (const l of listeners) l(notificationId);
    await Promise.resolve();
    expect(windows.update).toHaveBeenCalledWith(77, { focused: true });

    // Finish the borrow so the test resolves cleanly.
    resolveSend({ type: "borrow-response", allowed: true });
    await vi.runAllTimersAsync();
    await pending;
  });

  it("denies after background timeout when content script never responds", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Tab" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 11, tabId: 42, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockImplementationOnce(() => new Promise(() => undefined));
    tabs.sendMessage.mockResolvedValueOnce(undefined);

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.advanceTimersByTimeAsync(BACKGROUND_TIMEOUT_MS);
    expect(await pending).toMatchObject({ data: { reason: "confirmation_timeout" } });
    // Timeout must dismiss any in-flight overlay so Allow cannot linger.
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    const cancelMessage = tabs.sendMessage.mock.calls[1][1] as {
      type: string;
      requestId: string;
    };
    expect(cancelMessage.type).toBe("borrow-cancel");
  });

  it("dismisses the pending overlay and denies when aborted", async () => {
    tabs.get.mockResolvedValueOnce({ id: 42, title: "Borrow Target" });
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 11, tabId: 7, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockImplementationOnce(() => new Promise(() => undefined));
    tabs.sendMessage.mockResolvedValueOnce(undefined);

    const controller = new AbortController();
    const pending = requestBorrowConfirmation(42, {
      signal: controller.signal,
      deps: { tabs, windows, notifications },
    });
    await vi.waitFor(() => expect(tabs.sendMessage).toHaveBeenCalledTimes(1));
    controller.abort();
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({ code: "cancelled" });
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    const requestMessage = tabs.sendMessage.mock.calls[0][1] as { requestId: string };
    const cancelMessage = tabs.sendMessage.mock.calls[1][1] as {
      type: string;
      requestId: string;
    };
    expect(cancelMessage.type).toBe("borrow-cancel");
    expect(cancelMessage.requestId).toBe(requestMessage.requestId);
  });

  it("does not fail-open when tabs.get rejects — still surfaces confirmation to a candidate", async () => {
    // Regression: a transient tabs.get failure (SW teardown / page hiccup)
    // used to return true immediately, approving the borrow with no
    // confirmation UI. The tab was already fetched by the borrow pipeline
    // moments earlier, so the failure is transient — we must fall back to a
    // generic title and still ask the user.
    tabs.get.mockRejectedValueOnce(new Error("tab info unavailable"));
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 50, tabId: 7, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: false });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();
    const allowed = await pending;

    // The user's explicit deny must be honoured — NOT auto-allowed by the
    // earlier tabs.get rejection.
    expect(allowed).toMatchObject({ data: { reason: "user_denied" } });
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it("still allows an explicit overlay allow after a tabs.get rejection", async () => {
    tabs.get.mockRejectedValueOnce(new Error("tab info unavailable"));
    windows.getLastFocused.mockResolvedValueOnce(
      userWindowWithActiveTab({ windowId: 50, tabId: 7, url: "https://app.example/" }),
    );
    tabs.sendMessage.mockResolvedValueOnce({ type: "borrow-response", allowed: true });

    const pending = requestBorrowConfirmation(42, {
      deps: { tabs, windows, notifications },
    });
    await vi.runAllTimersAsync();
    const allowed = await pending;

    expect(allowed).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("injects Tier A content.js into the candidate user tab before sending borrow-request", async () => {
    const order: string[] = [];
    const executeScript = vi.fn(async () => {
      order.push("inject");
      return [];
    });
    vi.stubGlobal("chrome", { scripting: { executeScript } });
    try {
      windows.getLastFocused.mockResolvedValue(
        userWindowWithActiveTab({ windowId: 10, tabId: 77 }),
      );
      tabs.sendMessage.mockImplementation(async (_tabId: number, msg: { type?: string }) => {
        order.push(`send:${msg.type}`);
        if (msg.type === "borrow-request") {
          return { type: "borrow-response", allowed: true };
        }
        return undefined;
      });

      const pending = requestBorrowConfirmation(77, {
        deps: { tabs, windows, notifications },
      });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBe(true);
      expect(executeScript).toHaveBeenCalledWith({
        target: { tabId: 77 },
        files: ["content-scripts/content.js"],
      });
      expect(order[0]).toBe("inject");
      expect(order[1]).toBe("send:borrow-request");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to the active injectable tab of inPlaceWindowId only when no other user window exists", async () => {
    const hostWin = userWindowWithActiveTab({
      windowId: 100,
      tabId: 20,
      url: "https://user.example/in-place",
    });
    windows.getLastFocused.mockResolvedValue(hostWin);
    windows.getAll.mockResolvedValue([hostWin]);
    tabs.get.mockResolvedValue({ id: 20, title: "In-place Tab" });
    tabs.sendMessage.mockResolvedValue({ type: "borrow-response", allowed: true });

    // Cross-window borrow (no inPlaceWindowId) still fails closed.
    const noFallback = await requestBorrowConfirmation(20, {
      deps: {
        tabs,
        windows,
        notifications: null,
        isAgentWindowId: (id) => id === 100,
      },
    });
    expect(noFallback).toMatchObject({ data: { reason: "confirmation_ui_unavailable" } });

    // In-place borrow with no other user window uses the active injectable tab in window 100.
    const pendingInPlace = requestBorrowConfirmation(20, {
      deps: {
        tabs,
        windows,
        notifications: null,
        isAgentWindowId: (id) => id === 100,
        inPlaceWindowId: 100,
      },
    });
    await vi.runAllTimersAsync();
    await expect(pendingInPlace).resolves.toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledWith(
      20,
      expect.objectContaining({ type: "borrow-request", tabId: 20, isActiveTab: true }),
    );

    // When another user window exists, it is always preferred over inPlaceWindowId.
    const otherWin = userWindowWithActiveTab({
      windowId: 200,
      tabId: 99,
      url: "https://other.example/",
    });
    windows.getLastFocused.mockResolvedValue(hostWin);
    windows.getAll.mockResolvedValue([hostWin, otherWin]);
    tabs.sendMessage.mockClear();
    tabs.sendMessage.mockResolvedValue({ type: "borrow-response", allowed: true });
    const pendingWithOther = requestBorrowConfirmation(20, {
      deps: {
        tabs,
        windows,
        notifications: null,
        isAgentWindowId: (id) => id === 100,
        inPlaceWindowId: 100,
      },
    });
    await vi.runAllTimersAsync();
    await expect(pendingWithOther).resolves.toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledWith(
      99,
      expect.objectContaining({ type: "borrow-request", tabId: 20, isActiveTab: false }),
    );
  });
});

describe("isInjectableContentScriptUrl", () => {
  it("accepts http and https only", () => {
    expect(isInjectableContentScriptUrl("https://example.com/")).toBe(true);
    expect(isInjectableContentScriptUrl("http://localhost:5173/")).toBe(true);
  });

  it("rejects file: and ftp: (require user-toggle / no longer reliably inject CS)", () => {
    expect(isInjectableContentScriptUrl("file:///Users/me/page.html")).toBe(false);
    expect(isInjectableContentScriptUrl("ftp://archive.example/file")).toBe(false);
  });

  it("rejects restricted schemes", () => {
    expect(isInjectableContentScriptUrl(undefined)).toBe(false);
    expect(isInjectableContentScriptUrl("")).toBe(false);
    expect(isInjectableContentScriptUrl("about:blank")).toBe(false);
    expect(isInjectableContentScriptUrl("chrome://settings/")).toBe(false);
    expect(isInjectableContentScriptUrl("chrome-extension://abc/popup.html")).toBe(false);
    expect(isInjectableContentScriptUrl("chrome-untrusted://terminal/")).toBe(false);
    expect(isInjectableContentScriptUrl("edge://flags/")).toBe(false);
    expect(isInjectableContentScriptUrl("devtools://devtools/bundled/inspector.html")).toBe(false);
    expect(isInjectableContentScriptUrl("view-source:https://example.com/")).toBe(false);
    expect(isInjectableContentScriptUrl("data:text/html,foo")).toBe(false);
    expect(isInjectableContentScriptUrl("blob:https://example.com/abc")).toBe(false);
  });

  it("rejects the Chrome Web Store (both domains)", () => {
    expect(
      isInjectableContentScriptUrl("https://chrome.google.com/webstore/category/extensions"),
    ).toBe(false);
    expect(isInjectableContentScriptUrl("https://chromewebstore.google.com/")).toBe(false);
  });

  it("rejects the Edge Add-ons store", () => {
    expect(
      isInjectableContentScriptUrl(
        "https://microsoftedge.microsoft.com/addons/detail/browserskill/emacgiaaaiojkkpkddmmdfhmokgmnikg",
      ),
    ).toBe(false);
    // Non-store paths on the same host stay injectable.
    expect(isInjectableContentScriptUrl("https://microsoftedge.microsoft.com/")).toBe(true);
  });
});
