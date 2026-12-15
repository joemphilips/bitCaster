import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "../Settings";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { enablePushNotifications } from "@/lib/pushRegistration";
import { useToastStore } from "@/stores/toast";
import {
  PUSH_TEST_REGISTRATION_ID,
  PUSH_TEST_SIGNER,
  USER_AGENTS,
  pushTestBrowser,
  stubAccountEngine,
} from "@/test/pushTestBrowser";
import type { SettingsState } from "@/types/settings";

// ADR-059 decisions 4, 5 and 8: the notification part of Settings for a logged-in account.

const BROWSER_SWITCH = "Notifications in this browser";
const BLOCKED = "Notifications are blocked in your browser settings.";
const UNSUPPORTED = "Your browser does not support notifications.";
const IOS_STEPS = "Tap Share, then Add to Home Screen.";
const REGISTER = "POST /api/v1/account/push-registrations";

function settingsState(): SettingsState {
  return {
    general: { baseCurrency: "BTC", language: "en", theme: "dark", appVersion: "test" },
    cashu: { mints: [] },
    nostr: {
      signerMode: "nsec",
      connectionStatus: "connected",
      signerSource: "none",
      signerBackupState: "none",
      canRevealLocalNsec: false,
      profile: null,
      profileFetchStatus: "idle",
      relays: [],
      profileIndexerEnabled: true,
      tradeNotesEnabled: true,
    },
  };
}

const renderSettings = () =>
  render(<Settings activeCategory="general" settings={settingsState()} />);
const browserSwitch = () => screen.findByRole("switch", { name: BROWSER_SWITCH });
const turnOnForTheAccount = () =>
  enablePushNotifications({
    signer: PUSH_TEST_SIGNER,
    engine: createAuthenticatedBrowserEngineClient(PUSH_TEST_SIGNER),
  });

const browser = pushTestBrowser();
beforeEach(() => {
  browser.start();
  useToastStore.setState({ toasts: [] });
});
afterEach(() => browser.end());

describe("the notification state of this browser", () => {
  it.each([
    ["unsupported in a browser without push", null, UNSUPPORTED],
    ["denied when the browser blocks notices", "denied", BLOCKED],
  ] as const)("is %s", async (_name, permission, line) => {
    stubAccountEngine();
    if (permission) browser.push({ permission });
    renderSettings();
    const toggle = await browserSwitch();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(line)).toBeVisible();
    expect(screen.queryByText(IOS_STEPS)).toBeNull();
  });

  it("asks the browser, then subscribes, when the permission is not decided", async () => {
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "default", answer: "granted" });
    renderSettings();
    const toggle = await browserSwitch();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(push.notification.requestPermission).toHaveBeenCalledOnce();
    expect(push.manager.subscribe).toHaveBeenCalledOnce();
    expect(engine.requests).toContain(REGISTER);
  });

  it("stays off and shows the block when the user refuses the browser ask", async () => {
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "default", answer: "denied" });
    renderSettings();
    fireEvent.click(await browserSwitch());

    expect(await screen.findByText(BLOCKED)).toBeVisible();
    expect(await browserSwitch()).toHaveAttribute("aria-checked", "false");
    expect(push.manager.subscribe).not.toHaveBeenCalled();
    expect(engine.requests).not.toContain(REGISTER);
  });

  it("is off with a granted permission and the old local toggle, until the account turns it on", async () => {
    // A release 9 browser that turned on "Notify when a liked market closes" has the permission.
    localStorage.setItem(
      "bitcaster-settings",
      JSON.stringify({ state: { likedMarketCloseNotifications: true }, version: 0 }),
    );
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "granted" });
    renderSettings();
    const toggle = await browserSwitch();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(push.manager.subscribe).not.toHaveBeenCalled();
    expect(engine.requests).not.toContain(REGISTER);

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(push.notification.requestPermission).not.toHaveBeenCalled();
  });

  it("is pending while the engine registers this browser", async () => {
    const release = stubAccountEngine().holdRegistration();
    browser.push({ permission: "granted" });
    renderSettings();
    const toggle = await browserSwitch();

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-busy", "true"));
    expect(toggle).toBeDisabled();
    release();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(toggle).toHaveAttribute("aria-busy", "false");
    expect(toggle).toBeEnabled();
  });

  it("is subscribed for the account that turned notices on, and turns off in this browser", async () => {
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "granted" });
    await turnOnForTheAccount();
    renderSettings();
    const toggle = await browserSwitch();
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(engine.requests).toContain(
      `DELETE /api/v1/account/push-registrations/${PUSH_TEST_REGISTRATION_ID}`,
    );
    expect(engine.requests).not.toContain("DELETE /api/v1/account/push-registrations");
    expect(push.manager.current).toBeNull();
  });

  it("stays off and names the failure when the engine refuses the registration", async () => {
    stubAccountEngine({ failRegistration: true });
    const push = browser.push({ permission: "granted" });
    renderSettings();
    const toggle = await browserSwitch();

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([
        "Could not turn on notifications.",
      ]),
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(push.manager.current).toBeNull();
  });
});

describe("install guidance", () => {
  it("shows the iOS steps in place of the unsupported line outside the home screen", async () => {
    stubAccountEngine();
    browser.platform(USER_AGENTS.ios);
    renderSettings();
    expect(await browserSwitch()).toBeDisabled();
    expect(screen.getByText(IOS_STEPS)).toBeVisible();
    expect(screen.queryByText(UNSUPPORTED)).toBeNull();
  });

  it("offers the Android install from the browser prompt, once", async () => {
    stubAccountEngine();
    browser.push({ permission: "default" });
    browser.platform(USER_AGENTS.android);
    renderSettings();
    await browserSwitch();
    expect(screen.queryByRole("button", { name: "Install app" })).toBeNull();

    const prompt = vi.fn(async () => undefined);
    // The app shows its own control, so the browser shows no install banner.
    expect(browser.offerInstall(prompt).defaultPrevented).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "Install app" }));

    expect(prompt).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Install app" })).toBeNull());
  });

  it.each([
    ["iOS", USER_AGENTS.ios],
    ["Android", USER_AGENTS.android],
  ])("shows no install control in the installed %s app", async (_name, userAgent) => {
    stubAccountEngine();
    browser.push({ permission: "default" });
    browser.platform(userAgent, { standalone: true });
    renderSettings();
    browser.offerInstall();
    expect(await browserSwitch()).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Install app" })).toBeNull();
    expect(screen.queryByText(IOS_STEPS)).toBeNull();
  });
});

describe("account notification settings (ADR-059 decision 8)", () => {
  it("shows the engine values and changes one on the engine", async () => {
    const engine = stubAccountEngine();
    renderSettings();
    const titles = await screen.findByRole("switch", {
      name: "Show market titles in notifications",
    });
    const resolved = screen.getByRole("switch", { name: "A bookmarked market resolves" });
    const created = screen.getByRole("switch", { name: "A user I follow creates a market" });
    expect(titles).toHaveAttribute("aria-checked", "true");
    expect(resolved).toHaveAttribute("aria-checked", "false");
    expect(created).toHaveAttribute("aria-checked", "true");

    fireEvent.click(resolved);

    await waitFor(() => expect(resolved).toHaveAttribute("aria-checked", "true"));
    expect(engine.settings.resolutionNotices).toBe(true);
    expect(engine.requests).toContain("PUT /api/v1/account/settings/resolutionNotices");
  });

  it("turns notices off on all browsers of the account, also this one", async () => {
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "granted" });
    await turnOnForTheAccount();
    renderSettings();
    const toggle = await browserSwitch();
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications on all browsers" }));

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(engine.requests).toContain("DELETE /api/v1/account/push-registrations");
    expect(push.manager.current).toBeNull();
    // The other browsers show no change, so this browser names the result.
    expect(useToastStore.getState().toasts).toMatchObject([
      { type: "success", message: "Notifications are off on all browsers." },
    ]);
  });
});
