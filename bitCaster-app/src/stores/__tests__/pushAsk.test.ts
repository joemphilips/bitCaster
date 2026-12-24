import { useLoginDialogStore } from "../loginDialog";
import { incompleteAccounts, storeBrowserAccount } from "@/test/secretWriterTabs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { enablePushNotifications } from "@/lib/pushRegistration";
import { useBookmarkStore } from "../bookmarks";
import { useFollowStore } from "../follows";
import { usePushAskStore } from "../pushAsk";
import {
  stubContactRelay,
  PUSH_TEST_SIGNER,
  USER_AGENTS,
  pushTestBrowser,
  stubAccountEngine,
} from "@/test/pushTestBrowser";

// ADR-059 decision 5: the app asks in context once for each account in a browser, after the first
// bookmark or follow that the engine accepts. It never asks in a browser that cannot get notices.

const ALICE = PUSH_TEST_SIGNER.pubkey;
const BOB = "b2".repeat(32);
const MARKET_1 = "c1".repeat(32);
const MARKET_2 = "c2".repeat(32);
const CREATOR = "d4".repeat(32);

const asked = () => usePushAskStore.getState().reason;
const bookmark = (conditionId: string) => useBookmarkStore.getState().toggle(conditionId);
const follow = () => useFollowStore.getState().toggle(CREATOR);

async function login(subject: string | null) {
  await useBookmarkStore.getState().load(subject);
  await useFollowStore.getState().load(subject);
}

const browser = pushTestBrowser();
beforeEach(async () => {
  browser.start();
  storeBrowserAccount({});
  stubContactRelay();
  stubAccountEngine();
  await login(ALICE);
  usePushAskStore.getState().close();
});
afterEach(async () => {
  await login(null);
  browser.end();
});

describe("the ask after a bookmark or a follow", () => {
  it.each(incompleteAccounts)("opens %s before social changes", async (_, device) => {
    storeBrowserAccount(device);
    for (const action of [() => bookmark(MARKET_1), follow]) {
      useLoginDialogStore.getState().closeLogin();
      await action();
      expect(useLoginDialogStore.getState().isOpen).toBe(true);
    }
  });
  it("appears after the first bookmark of the account, and not again", async () => {
    browser.push({ permission: "default" });
    await bookmark(MARKET_1);
    expect(asked()).toBe("bookmark");

    usePushAskStore.getState().close();
    await bookmark(MARKET_2);
    await follow();
    expect(asked()).toBeNull();
  });

  it("appears after the first follow of the account", async () => {
    browser.push({ permission: "granted" });
    await follow();
    expect(asked()).toBe("follow");
  });

  it("appears once for each account in this browser", async () => {
    browser.push({ permission: "default" });
    await bookmark(MARKET_1);
    usePushAskStore.getState().close();

    await login(BOB);
    await bookmark(MARKET_1);
    expect(asked()).toBe("bookmark");
  });

  it("does not appear for a removal or a refused change", async () => {
    browser.push({ permission: "default" });
    useBookmarkStore.setState({ markets: [MARKET_1] });
    await bookmark(MARKET_1);
    expect(asked()).toBeNull();

    stubAccountEngine({ refuse: true });
    await bookmark(MARKET_2);
    stubContactRelay(true);
    await follow();
    expect(asked()).toBeNull();

    // The refused changes did not use the one ask of the account.
    stubAccountEngine();
    stubContactRelay();
    await follow();
    expect(asked()).toBe("follow");
  });

  it("does not appear in a browser without push", async () => {
    await bookmark(MARKET_1);
    await follow();
    expect(asked()).toBeNull();
  });

  it("appears with the install steps on iOS outside the home screen", async () => {
    browser.platform(USER_AGENTS.ios);
    await bookmark(MARKET_1);
    expect(asked()).toBe("bookmark");
  });

  it("does not appear when the browser blocks notices or the account already gets them", async () => {
    const push = browser.push({ permission: "denied" });
    await bookmark(MARKET_1);
    expect(asked()).toBeNull();

    push.permission("granted");
    await enablePushNotifications({
      signer: PUSH_TEST_SIGNER,
      engine: createAuthenticatedBrowserEngineClient(PUSH_TEST_SIGNER),
    });
    await follow();
    expect(asked()).toBeNull();
  });
});
