import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { nip19 } from "nostr-tools";
import { finalizeEvent, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalIdentityClaim } from "@bitcaster/client-sdk/nostrExternalIdentity";
import { ToastContainer } from "@/components/ui/Toast";
import i18n from "@/i18n";
import { getNdk } from "@/lib/nostr";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { installTestLockManager } from "@/test/webLocks";
import { LinkedAccounts } from "../LinkedAccounts";

const relay = vi.hoisted(() => ({
  queryBrowserProfileRelayFilters:
    vi.fn<(url: string, filters: unknown, receive: (event: Event) => void) => Promise<void>>(),
  publishBrowserProfileRelay:
    vi.fn<(url: string, event: Event) => Promise<"accepted" | "rejected">>(),
}));
vi.mock("@/lib/browserProfileRelay", () => relay);

const key = new Uint8Array(32).fill(9);
const pubkey = getPublicKey(key);
const text = `Verifying that I control the following Nostr public key: ${nip19.npubEncode(pubkey)}`;
const relays = ["wss://one.example", "wss://two.example"];
const NOT_FOUND = "We could not find the text there. Check the link and try again.";
const initialSettings = useSettingsStore.getState();
let locks: ReturnType<typeof installTestLockManager>;
let signer: NDKPrivateKeySigner;
let fetchPost: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
let proofs = 0;

// A pass stays for the life of the module, so each test needs its own post.
const nextGist = () => (++proofs).toString(16).padStart(32, "a");
const nextPost = () => String(1_690_000_000_000_000_000n + BigInt(++proofs));
const gistUrl = (id: string) => `https://gist.github.com/Alice/${id}`;

function gist(content = text) {
  const at = "2026-12-01T00:00:00Z";
  return Response.json({
    owner: { login: "Alice" },
    created_at: at,
    fork_of: null,
    history: [{ user: { login: "Alice" }, committed_at: at }],
    files: { proof: { truncated: false, content } },
  });
}
function post(id: string) {
  const url = `https://x.com/alice/status/${id}`;
  return Response.json({
    url,
    author_url: "https://x.com/alice",
    html: `<blockquote class="twitter-tweet"><p lang="en">${text}</p>&mdash; Alice (@alice) <a href="${url}">May 1</a></blockquote>\n`,
  });
}
/** The relays hold this list; null is a relay that does not answer. */
function serve(...lists: (string[][] | null)[]) {
  relay.queryBrowserProfileRelayFilters.mockImplementation(async (url, _filters, receive) => {
    const tags = lists[relays.indexOf(url)];
    if (tags === null) throw new Error("down");
    if (tags?.length)
      receive(finalizeEvent({ kind: 10011, created_at: 5, tags, content: "" }, key));
  });
}
const published = () =>
  relay.publishBrowserProfileRelay.mock.calls.map(([url, event]) => ({ url, tags: event.tags }));

function Accounts({ initial }: { initial: readonly ExternalIdentityClaim[] }) {
  const [claims, setClaims] = useState(initial);
  return (
    <>
      <LinkedAccounts pubkey={pubkey} claims={claims} onChange={setClaims} />
      <ToastContainer />
    </>
  );
}
async function open(platform: "X" | "GitHub" = "GitHub") {
  const user = userEvent.setup();
  const view = render(<Accounts initial={[]} />);
  await user.click(screen.getByRole("button", { name: "Link an account" }));
  await user.click(screen.getByRole("button", { name: platform }));
  const submit = (link: string) =>
    user.type(screen.getByRole("textbox"), `{Control>}a{/Control}${link}{Enter}`);
  return { user, view, submit };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  locks = installTestLockManager();
  signer = new NDKPrivateKeySigner("09".repeat(32));
  vi.spyOn(signer, "sign");
  getNdk().signer = signer;
  fetchPost = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => gist());
  vi.stubGlobal("fetch", fetchPost);
  relay.queryBrowserProfileRelayFilters.mockReset();
  serve([], []);
  relay.publishBrowserProfileRelay.mockReset().mockResolvedValue("accepted");
  useToastStore.setState({ toasts: [] });
  useSettingsStore.setState({
    nostrSignerMode: "nip07",
    nsecSecret: null,
    profileIndexerEnabled: false,
    relays: relays.map((url) => ({ url, connectionStatus: "disconnected" as const })),
  });
});
afterEach(() => {
  cleanup();
  getNdk().signer = undefined;
  locks.restore();
  useSettingsStore.setState(initialSettings, true);
  vi.unstubAllGlobals();
});

describe("link an account", () => {
  it("copies the text, opens X with it, and publishes the checked post beside the other links", async () => {
    const { user, submit } = await open("X");
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    expect(screen.getByText(text)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copy to Clipboard" }));
    expect(writeText).toHaveBeenCalledWith(text);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeVisible();
    const openX = screen.getByRole("link", { name: "Open X" });
    expect(openX).toHaveAttribute(
      "href",
      `https://x.com/intent/post?text=${encodeURIComponent(text)}`,
    );
    expect(openX).toHaveAttribute("target", "_blank");
    expect(openX).toHaveAttribute("rel", "noopener noreferrer");
    expect(fetchPost).not.toHaveBeenCalled();

    const id = nextPost();
    const other = ["i", "github:bob", nextGist()];
    fetchPost.mockResolvedValue(post(id));
    serve([other], []);
    await submit(`x.com/Alice/status/${id}?s=20`);

    expect(await screen.findByText("Account linked.")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("X: @alice")).toBeVisible();
    const tags = [["i", "twitter:alice", id], other];
    expect(published()).toEqual(relays.map((url) => ({ url, tags })));
    expect(verifyEvent(relay.publishBrowserProfileRelay.mock.calls[0]![1])).toBe(true);
  });

  it("links a gist in Japanese", async () => {
    const { submit } = await open();
    await act(() => i18n.changeLanguage("ja"));
    expect(screen.getByText("1. この文をGistとして公開")).toBeVisible();
    expect(screen.getByRole("link", { name: "GitHubを開く" })).toHaveAttribute(
      "href",
      "https://gist.github.com/",
    );
    const id = nextGist();
    await submit(gistUrl(id));
    expect(await screen.findByText("アカウントを連携しました。")).toBeVisible();
    expect(published()[0]!.tags).toEqual([["i", "github:alice", id]]);
  });

  it.each([
    ["X", "https://x.com/alice", "This is not a link to a post on X."],
    ["GitHub", "https://github.com/alice", "This is not a link to a gist."],
  ] as const)("asks nobody about a wrong %s link", async (platform, link, message) => {
    const { user } = await open(platform);
    const field = screen.getByRole("textbox");
    await user.type(field, link);
    await user.click(screen.getByRole("button", { name: "Link" }));
    expect(field).toHaveAccessibleDescription(message);
    expect(field).toHaveFocus();
    expect(fetchPost).not.toHaveBeenCalled();
    expect(signer.sign).not.toHaveBeenCalled();
    await user.type(field, "x");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["has another key", () => gist(text.replace("npub1", "npub1q"))],
    ["does not exist", () => new Response(null, { status: 404 })],
  ])("signs nothing when the post %s, and checks a corrected post again", async (_name, answer) => {
    const { submit } = await open();
    const id = nextGist();
    fetchPost.mockImplementationOnce(async () => answer());
    await submit(gistUrl(id));
    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_FOUND);
    expect(screen.getByRole("textbox")).toHaveFocus();
    expect(signer.sign).not.toHaveBeenCalled();
    expect(relay.queryBrowserProfileRelayFilters).not.toHaveBeenCalled();
    await submit(gistUrl(id));
    expect(await screen.findByText("Account linked.")).toBeVisible();
    expect(fetchPost).toHaveBeenCalledTimes(2);
  });

  it("asks before it replaces links on a relay that did not answer, again for each link", async () => {
    serve([], null);
    const { user, submit } = await open();
    await submit(gistUrl(nextGist()));
    expect(await screen.findByRole("button", { name: "Link anyway" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(/^Some relays did not answer\./);
    expect(signer.sign).not.toHaveBeenCalled();

    await submit(gistUrl(nextGist()));
    expect(await screen.findByRole("button", { name: "Link anyway" })).toBeEnabled();
    expect(signer.sign).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Link anyway" }));
    expect(await screen.findByText("Account linked.")).toBeVisible();
    expect(fetchPost).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => void, RegExp, number]>([
    [
      "the user refuses the signature",
      () => vi.mocked(signer.sign).mockRejectedValue(new Error("no")),
      /^Profile signing was refused/,
      0,
    ],
    [
      "the signer returns a wrong signature",
      () => vi.mocked(signer.sign).mockResolvedValue("0".repeat(128)),
      /^Profile signing was refused/,
      0,
    ],
    [
      "the present list is damaged",
      () =>
        relay.queryBrowserProfileRelayFilters.mockImplementation(async (_url, _filters, receive) =>
          receive({ kind: 10011, created_at: 5, id: "0", pubkey, tags: [], content: "", sig: "0" }),
        ),
      /^Profile metadata is incomplete/,
      0,
    ],
    ["no relay answers", () => serve(null, null), /^The profile read failed/, 0],
    [
      "no relay confirms",
      () => relay.publishBrowserProfileRelay.mockResolvedValue("rejected"),
      /^No relay confirmed the update/,
      2,
    ],
    ["the browser has no locks", () => locks.restore(), /^This browser cannot safely/, 0],
    [
      "the signer is another account",
      () => (getNdk().signer = new NDKPrivateKeySigner("0a".repeat(32))),
      /^The signer or relay selection changed/,
      0,
    ],
  ])("keeps the link and says so when %s", async (_name, arrange, message, sent) => {
    const { submit } = await open();
    arrange();
    const link = gistUrl(nextGist());
    await submit(link);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("textbox")).toHaveValue(link);
    expect(published()).toHaveLength(sent);
  });

  describe.each([
    ["a changed signer", () => useSettingsStore.setState({ nostrSignerMode: "none" })],
    ["a replaced signer", () => (getNdk().signer = new NDKPrivateKeySigner("09".repeat(32)))],
    ["a closed dialog", () => screen.getByRole("button", { name: "Cancel" }).click()],
    ["a closed page", () => cleanup()],
  ])("%s", (name, stop) => {
    it.each(["check", "read", "signature", "publication"] as const)(
      "stops the %s",
      async (step) => {
        let release = () => {};
        const gate = new Promise<void>((resolve) => (release = resolve));
        const { sign } = NDKPrivateKeySigner.prototype;
        const reached = {
          check: fetchPost.mockImplementation(async () => {
            if (step === "check") await gate;
            return gist();
          }),
          read: relay.queryBrowserProfileRelayFilters.mockImplementation(async () => {
            if (step === "read") await gate;
          }),
          signature: vi.mocked(signer.sign).mockImplementation(async (event) => {
            if (step === "signature") await gate;
            return sign.call(signer, event);
          }),
          publication: relay.publishBrowserProfileRelay.mockImplementation(async () => {
            if (step === "publication") await gate;
            return "accepted";
          }),
        }[step];
        reached.mockClear();
        const { submit } = await open();
        await submit(gistUrl(nextGist()));
        await waitFor(() => expect(reached).toHaveBeenCalled());
        act(() => void stop());
        if (step === "check" && name !== "a replaced signer")
          expect(fetchPost.mock.calls[0]![1].signal!.aborted).toBe(true);
        await act(async () => {
          release();
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        if (step === "check" || step === "read") expect(signer.sign).not.toHaveBeenCalled();
        if (step !== "publication") expect(published()).toEqual([]);
        if (name === "a replaced signer" && step === "publication") return;
        expect(useToastStore.getState().toasts).toEqual([]);
        expect(screen.queryByRole("alert")?.textContent ?? "").toMatch(
          name.endsWith("signer") ? /^The signer or relay selection changed/ : /^$/,
        );
      },
    );
  });

  it("opens with the keyboard, stays open for a click beside it, and closes with Escape", async () => {
    const user = userEvent.setup();
    render(<Accounts initial={[]} />);
    screen.getByRole("button", { name: "Link an account" }).focus();
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Link an account" });
    await user.click(dialog);
    expect(dialog).toBeVisible();
    act(() => void dialog.dispatchEvent(new window.Event("cancel", { cancelable: true })));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("remove a linked account", () => {
  const claims: ExternalIdentityClaim[] = [
    { platform: "twitter", identity: "alice", proof: "1700000000000000000" },
    { platform: "github", identity: "alice", proof: "b".repeat(32) },
  ];
  const tags = claims.map(({ platform, identity, proof }) => [
    "i",
    `${platform}:${identity}`,
    proof,
  ]);

  it("publishes the list without the account and checks no post", async () => {
    serve(tags, tags);
    render(<Accounts initial={claims} />);
    await userEvent.click(screen.getByRole("button", { name: "Unlink X: @alice" }));
    await waitFor(() => expect(screen.queryByText("X: @alice")).toBeNull());
    expect(screen.getByText("GitHub: alice")).toBeVisible();
    expect(published()[0]!.tags).toEqual([tags[1]]);
    expect(fetchPost).not.toHaveBeenCalled();
  });

  it("removes an account that the relays no longer have, without a new list", async () => {
    serve([tags[1]!], [tags[1]!]);
    render(<Accounts initial={claims} />);
    await userEvent.click(screen.getByRole("button", { name: "Unlink X: @alice" }));
    await waitFor(() => expect(screen.queryByText("X: @alice")).toBeNull());
    expect(published()).toEqual([]);
  });

  it.each([
    ["no relay answers", () => serve(null, null)],
    ["a relay without the list answers and another does not", () => serve([], null)],
  ])("keeps the account when %s", async (_name, arrange) => {
    arrange();
    render(<Accounts initial={claims} />);
    await userEvent.click(screen.getByRole("button", { name: "Unlink X: @alice" }));
    expect(await screen.findByText("Could not unlink the account. Try again.")).toBeVisible();
    expect(screen.getByText("X: @alice")).toBeVisible();
    expect(published()).toEqual([]);
  });
});
