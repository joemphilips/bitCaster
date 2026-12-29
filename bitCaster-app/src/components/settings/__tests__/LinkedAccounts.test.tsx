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
const NO_ANSWER = "Could not check the post. Try again later.";
const FAILED = "Could not link the account. Try again.";
const LOCK = `bitcaster:external-identities:${pubkey}`;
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
async function open(
  platform: "X" | "GitHub" = "GitHub",
  initial: readonly ExternalIdentityClaim[] = [],
) {
  const user = userEvent.setup();
  const view = render(<Accounts initial={initial} />);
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
    // The list on the relays can have an account that this page did not know.
    expect(screen.getByText("X: @alice")).toBeVisible();
    expect(screen.getByText("GitHub: bob")).toBeVisible();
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

  it.each([
    ["refuses", async () => new Response(null, { status: 403 })],
    ["sends a web page", async () => new Response("<html></html>")],
    ["cannot be reached", () => Promise.reject(new Error("down"))],
  ])("does not blame the link when the platform %s", async (_name, answer) => {
    const { submit } = await open();
    fetchPost.mockImplementation(answer);
    await submit(gistUrl(nextGist()));
    expect(await screen.findByRole("alert")).toHaveTextContent(NO_ANSWER);
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it("asks the platform again for a post that passed before", async () => {
    const { user, submit } = await open();
    const link = gistUrl(nextGist());
    await submit(link);
    await screen.findByText("Account linked.");
    fetchPost.mockResolvedValue(new Response(null, { status: 404 }));
    await user.click(screen.getByRole("button", { name: "Link an account" }));
    await user.click(screen.getByRole("button", { name: "GitHub" }));
    await submit(link);
    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_FOUND);
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });

  it("replaces the post of an account that is already linked", async () => {
    const [old, id] = [nextGist(), nextGist()];
    serve([["i", "github:alice", old]], []);
    const { submit } = await open("GitHub", [
      { platform: "github", identity: "alice", proof: old },
    ]);
    await submit(gistUrl(id));
    await screen.findByText("Account linked.");
    expect(screen.getByRole("link", { name: "GitHub: alice" })).toHaveAttribute(
      "href",
      `https://gist.github.com/alice/${id}`,
    );
    expect(published()[0]!.tags).toEqual([["i", "github:alice", id]]);
  });

  it("starts nothing for a second submit, and Cancel still stops the first one", async () => {
    const { user, submit } = await open();
    fetchPost.mockImplementation(() => new Promise(() => {}));
    await submit(gistUrl(nextGist()));
    await user.type(screen.getByRole("textbox"), "x{Enter}");
    await user.click(screen.getByRole("button", { name: "Link" }));
    expect(fetchPost).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fetchPost.mock.calls[0]![1].signal!.aborted).toBe(true);
  });

  it.each([true, false])("waits for the edit of another tab (cancelled: %s)", async (cancelled) => {
    let release = () => {};
    const other = locks.manager.request(LOCK, () => new Promise<void>((done) => (release = done)));
    const { user, submit } = await open();
    await submit(gistUrl(nextGist()));
    await waitFor(() => expect(locks.manager.waiting(LOCK)).toBe(1));
    expect(relay.queryBrowserProfileRelayFilters).not.toHaveBeenCalled();
    if (cancelled) {
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(locks.manager.waiting(LOCK)).toBe(0);
    }
    await act(async () => {
      release();
      await other;
    });
    if (!cancelled) expect(await screen.findByText("Account linked.")).toBeVisible();
    expect(signer.sign).toHaveBeenCalledTimes(cancelled ? 0 : 1);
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
    expect(fetchPost).toHaveBeenCalledTimes(3);
  });

  it.each<[string, () => void, number]>([
    [
      "the user refuses the signature",
      () => vi.mocked(signer.sign).mockRejectedValue(new Error("no")),
      0,
    ],
    [
      "the signer returns a wrong signature",
      () => vi.mocked(signer.sign).mockResolvedValue("0".repeat(128)),
      0,
    ],
    [
      "the present list is damaged",
      () =>
        relay.queryBrowserProfileRelayFilters.mockImplementation(async (_url, _filters, receive) =>
          receive({ kind: 10011, created_at: 5, id: "0", pubkey, tags: [], content: "", sig: "0" }),
        ),
      0,
    ],
    ["no relay answers", () => serve(null, null), 0],
    ["no relay confirms", () => relay.publishBrowserProfileRelay.mockResolvedValue("rejected"), 2],
    ["the browser has no locks", () => locks.restore(), 0],
    [
      "the signer is another account",
      () => (getNdk().signer = new NDKPrivateKeySigner("0a".repeat(32))),
      0,
    ],
  ])("keeps the link and says so when %s", async (_name, arrange, sent) => {
    const { submit } = await open();
    arrange();
    const link = gistUrl(nextGist());
    await submit(link);
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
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
        expect(screen.queryByRole("alert")?.textContent).toBe(
          name.endsWith("signer") ? FAILED : undefined,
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

  const unlink = (account: string) => screen.getByRole("button", { name: `Unlink ${account}` });

  it("publishes the list without the account, checks no post, and moves the focus", async () => {
    serve(tags, tags);
    render(<Accounts initial={claims} />);
    await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(2));
    await userEvent.click(unlink("X: @alice"));
    await waitFor(() => expect(screen.queryByText("X: @alice")).toBeNull());
    expect(unlink("GitHub: alice")).toHaveFocus();
    expect(published()[0]!.tags).toEqual([tags[1]]);
    expect(fetchPost).toHaveBeenCalledTimes(2);

    serve([tags[1]!], []);
    await userEvent.click(unlink("GitHub: alice"));
    await waitFor(() => expect(screen.queryByText("GitHub: alice")).toBeNull());
    expect(screen.getByRole("button", { name: "Link an account" })).toHaveFocus();
  });

  it("permits no second action during a removal", async () => {
    serve(tags, tags);
    let release = () => {};
    relay.publishBrowserProfileRelay.mockImplementation(
      () => new Promise((resolve) => (release = () => resolve("accepted"))),
    );
    render(<Accounts initial={claims} />);
    await userEvent.click(unlink("X: @alice"));
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
    await waitFor(() => expect(published()).toHaveLength(2));
    release();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  });

  it("shows the list of the relays when they no longer have the account", async () => {
    serve([["i", "github:bob", "c".repeat(32)]], []);
    render(<Accounts initial={claims} />);
    await userEvent.click(screen.getByRole("button", { name: "Unlink X: @alice" }));
    expect(await screen.findByText("GitHub: bob")).toBeVisible();
    expect(screen.queryByText(/alice/)).toBeNull();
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
