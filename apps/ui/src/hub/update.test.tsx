import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UpdateState } from "../engine/update";
import { installTauri } from "../test/tauri";
import { Hub } from "../windows/Hub";

const OFFER: UpdateState = {
  phase: "available", currentVersion: "1.0.1", version: "1.1.0", notes: "Fixes", lastChecked: 1,
  downloaded: 0, total: null, waiting: false, skipped: false, error: null,
};

let tauri: ReturnType<typeof installTauri> | null = null;
afterEach(() => { tauri?.uninstall(); tauri = null; });

/** The whole Hub, so the test fails if the banner is ever unplugged. */
async function mount(state: UpdateState) {
  const t = (tauri = installTauri({
    get_update_state: () => state,
    get_history: () => [],
  }));
  render(<Hub />);
  await waitFor(() => expect(t.calls.some((c) => c.cmd === "get_update_state")).toBe(true));
  await act(async () => {});
  return t;
}
const install = () => screen.queryByRole("button", { name: "Install & restart" });

describe("Hub update banner", () => {
  it("tells the user about an update found before the Hub was listening", async () => {
    await mount(OFFER);
    expect(await screen.findByText("Version 1.1.0 is available. You have 1.0.1.")).toBeTruthy();
    expect(install()).toBeTruthy();
  });

  it("appears when the event arrives, and follows the download to the wait", async () => {
    const t = await mount({ ...OFFER, phase: "idle", version: null });
    expect(screen.queryByText(/1\.1\.0/)).toBeNull();
    act(() => t.emit("update://available", OFFER));
    expect(screen.getByText(/1\.1\.0 is available/)).toBeTruthy();
    act(() => t.emit("update://progress", { ...OFFER, phase: "downloading", downloaded: 1, total: 2 }));
    expect(screen.getByRole("progressbar").getAttribute("value")).toBe("50");
    act(() => t.emit("update://ready", { ...OFFER, phase: "ready", waiting: true }));
    expect(screen.getByText(/when you finish dictating/)).toBeTruthy();
    expect(install()).toBeNull();
    act(() => t.emit("update://error", { ...OFFER, phase: "error", error: "disk full" }));
    expect(screen.getByRole("alert").textContent).toBe("disk full");
    expect(install()).toBeTruthy();
  });

  it("downloads then installs from the banner", async () => {
    const t = await mount(OFFER);
    fireEvent.click(await screen.findByRole("button", { name: "Install & restart" }));
    await waitFor(() => expect(t.calls.some((c) => c.cmd === "install_update_and_restart")).toBe(true));
    expect(t.calls.some((c) => c.cmd === "download_update")).toBe(true);
  });

  it("stays quiet for a skipped version", async () => {
    await mount({ ...OFFER, skipped: true });
    expect(screen.queryByText(/1\.1\.0/)).toBeNull();
    expect(install()).toBeNull();
  });

  it("goes away on Later and stays away when the same version is announced again", async () => {
    const t = await mount(OFFER);
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    expect(install()).toBeNull();
    act(() => t.emit("update://available", OFFER));
    expect(install()).toBeNull();
    act(() => t.emit("update://available", { ...OFFER, version: "1.2.0" }));
    expect(install()).toBeTruthy();
  });
});
