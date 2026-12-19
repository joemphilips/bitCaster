import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePushAskStore } from "@/stores/pushAsk";
import { USER_AGENTS, pushTestBrowser, stubAccountEngine } from "@/test/pushTestBrowser";
import { PushAskDialog } from "../PushAskDialog";

// ADR-059 decision 5: the ask after a bookmark or a follow, with the install guidance.

const ENABLE = "Enable notifications";
const INSTALL = "Install app";

function ask(reason: "bookmark" | "follow") {
  usePushAskStore.setState({ reason });
  render(<PushAskDialog />);
}

const browser = pushTestBrowser();
beforeEach(() => browser.start());
afterEach(() => {
  usePushAskStore.getState().close();
  browser.end();
});

describe("PushAskDialog", () => {
  it.each([
    ["bookmark", "Get a notification when a bookmarked market resolves?"],
    ["follow", "Get a notification when a user you follow creates a market?"],
  ] as const)("asks after a %s and turns notices on", async (reason, question) => {
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "default", answer: "granted" });
    ask(reason);
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(question);

    fireEvent.click(screen.getByRole("button", { name: ENABLE }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(push.notification.requestPermission).toHaveBeenCalledOnce();
    expect(engine.requests).toContain("POST /api/v1/account/push-registrations");
  });

  it("closes with Not now and changes nothing", () => {
    const engine = stubAccountEngine();
    const push = browser.push({ permission: "default" });
    ask("bookmark");

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(push.notification.requestPermission).not.toHaveBeenCalled();
    expect(engine.requests).toEqual([]);
  });

  it("shows the iOS steps in place of the action outside the home screen", () => {
    browser.platform(USER_AGENTS.ios);
    ask("bookmark");
    expect(screen.getByText("Tap Share, then Add to Home Screen.")).toBeVisible();
    expect(screen.queryByRole("button", { name: ENABLE })).toBeNull();
  });

  it("offers the Android install beside the action", async () => {
    browser.push({ permission: "default" });
    browser.platform(USER_AGENTS.android);
    const prompt = vi.fn(async () => undefined);
    browser.offerInstall(prompt);
    ask("follow");

    expect(screen.getByRole("button", { name: ENABLE })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: INSTALL }));
    expect(prompt).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("button", { name: INSTALL })).toBeNull());
  });

  it("shows no install control in the installed app", () => {
    browser.push({ permission: "default" });
    browser.platform(USER_AGENTS.android, { standalone: true });
    browser.offerInstall();
    ask("bookmark");
    expect(screen.getByRole("button", { name: ENABLE })).toBeEnabled();
    expect(screen.queryByRole("button", { name: INSTALL })).toBeNull();
  });
});
