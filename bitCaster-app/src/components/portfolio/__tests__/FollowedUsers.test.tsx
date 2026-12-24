import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { nip19 } from "nostr-tools";
import { getNdk } from "@/lib/nostr";
import { useFollowStore } from "@/stores/follows";
import { useSettingsStore } from "@/stores/settings";
import { FollowedUsers } from "../FollowedUsers";

const SUBJECT = "a".repeat(64);
const A = "b".repeat(64);
const B = "c".repeat(64);

function engine(pubkeys: string[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input)).pathname === "/api/v1/account/follows"
        ? Response.json({ pubkeys, eventId: null, createdAt: null })
        : Response.json({ code: "not-found" }, { status: 404 }),
    ),
  );
}

beforeEach(async () => {
  getNdk().signer = new NDKPrivateKeySigner("11".repeat(32));
  await useFollowStore.getState().load(null);
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: SUBJECT });
});

afterEach(() => {
  getNdk().signer = undefined;
  useSettingsStore.setState({ signerConnectionStatus: "disconnected", signerPublicKey: null });
  vi.unstubAllGlobals();
});

describe("FollowedUsers", () => {
  it("lists the followed users, newest first, with links to their pages", async () => {
    engine([A, B]);
    render(<FollowedUsers />, { wrapper: MemoryRouter });

    const list = await screen.findByRole("region", { name: "Following" });
    await waitFor(() =>
      expect(
        within(list)
          .getAllByRole("link")
          .map((link) => link.getAttribute("href")),
      ).toEqual([`/user/${nip19.npubEncode(A)}`, `/user/${nip19.npubEncode(B)}`]),
    );
  });

  it("shows nothing without a follow", async () => {
    engine([]);
    render(<FollowedUsers />, { wrapper: MemoryRouter });

    await waitFor(() => expect(useFollowStore.getState().read).toBe("ready"));
    expect(screen.queryByRole("region", { name: "Following" })).not.toBeInTheDocument();
  });
});
