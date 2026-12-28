import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundSetting } from "./background-setting";

/** In-memory `chrome.permissions` holding one grant. */
function fakePermissions(initial: boolean) {
  let granted = initial;
  const change = (value: boolean) => {
    granted = value;
    return true;
  };
  return {
    contains: vi.fn(async () => granted),
    request: vi.fn(async () => change(true)),
    remove: vi.fn(async () => change(false)),
  };
}

const toggle = () => screen.getByRole("switch", { name: "关闭窗口后保持可用" });
const isOn = () => toggle().getAttribute("aria-checked") === "true";
const ready = () => waitFor(() => expect((toggle() as HTMLButtonElement).disabled).toBe(false));

describe("BackgroundSetting", () => {
  let permissions: ReturnType<typeof fakePermissions>;

  function setup(granted: boolean) {
    permissions = fakePermissions(granted);
    vi.stubGlobal("chrome", { permissions });
  }

  beforeEach(() => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0)");
    setup(false);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows whether the permission is already granted", async () => {
    setup(true);
    render(<BackgroundSetting />);
    await ready();
    expect(isOn()).toBe(true);
  });

  it("requests only the background permission, inside the click", async () => {
    render(<BackgroundSetting />);
    await ready();
    expect(isOn()).toBe(false);
    fireEvent.click(toggle());
    // Asserted before any await: Chromium rejects requests outside a user gesture.
    expect(permissions.request).toHaveBeenCalledWith({ permissions: ["background"] });
    await waitFor(() => expect(isOn()).toBe(true));
  });

  it("removes the permission when turned off", async () => {
    setup(true);
    render(<BackgroundSetting />);
    await ready();
    fireEvent.click(toggle());
    await waitFor(() => expect(isOn()).toBe(false));
    expect(permissions.remove).toHaveBeenCalledWith({ permissions: ["background"] });
  });

  it("stays off without an error when the user declines", async () => {
    permissions.request.mockResolvedValue(false);
    render(<BackgroundSetting />);
    await ready();
    fireEvent.click(toggle());
    await ready();
    expect(isOn()).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the current state and reports a failed change", async () => {
    permissions.request.mockRejectedValue(new Error("blocked by policy"));
    render(<BackgroundSetting />);
    await ready();
    fireEvent.click(toggle());
    await screen.findByRole("alert");
    expect(isOn()).toBe(false);
  });

  it("is hidden on macOS, where the browser already keeps running", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh)");
    const { container } = render(<BackgroundSetting />);
    expect(container.innerHTML).toBe("");
  });

  it("is hidden on Firefox", () => {
    vi.stubGlobal("browser", { runtime: { getBrowserInfo: vi.fn() } });
    const { container } = render(<BackgroundSetting />);
    expect(container.innerHTML).toBe("");
  });
});
