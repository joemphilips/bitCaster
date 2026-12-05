import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copySecretToClipboard } from "../secretClipboard";

const SECRET = "nsec1secret";
const notFocused = () => new DOMException("Document is not focused.", "NotAllowedError");

let content = "";
let focused = true;
const clipboard = {
  writeText: vi.fn(),
  readText: vi.fn(),
};

beforeEach(() => {
  vi.useFakeTimers();
  content = "";
  focused = true;
  clipboard.writeText.mockReset().mockImplementation(async (value: string) => {
    content = value;
  });
  clipboard.readText.mockReset().mockImplementation(async () => content);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

/** The page gets focus again. Advancing the fake clock by 0 drains the retry. */
async function regainFocus() {
  focused = true;
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
}

describe("copySecretToClipboard", () => {
  it("reports a refused write and schedules no clear", async () => {
    clipboard.writeText.mockRejectedValueOnce(new Error("denied"));

    expect(await copySecretToClipboard(SECRET)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it("clears the secret after 60 s", async () => {
    expect(await copySecretToClipboard(SECRET)).toBe(true);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(content).toBe(SECRET);
    await vi.advanceTimersByTimeAsync(1);
    expect(content).toBe("");
  });

  it("keeps other content that replaced the secret", async () => {
    await copySecretToClipboard(SECRET);
    content = "a note";

    await vi.advanceTimersByTimeAsync(60_000);

    expect(content).toBe("a note");
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
  });

  it.each(["read", "write"] as const)(
    "retries a clear whose %s failed without focus when the page gets focus again",
    async (step) => {
      await copySecretToClipboard(SECRET);
      focused = false;
      if (step === "read") clipboard.readText.mockRejectedValueOnce(notFocused());
      else clipboard.writeText.mockRejectedValueOnce(notFocused());

      await vi.advanceTimersByTimeAsync(60_000);
      expect(content).toBe(SECRET);

      await regainFocus();
      expect(content).toBe("");
    },
  );

  it("keeps other content when a retried clear finds it", async () => {
    await copySecretToClipboard(SECRET);
    focused = false;
    clipboard.readText.mockRejectedValueOnce(notFocused());
    await vi.advanceTimersByTimeAsync(60_000);
    content = "a note";

    await regainFocus();

    expect(content).toBe("a note");
    expect(clipboard.readText).toHaveBeenCalledTimes(2);
  });

  it("does not retry when the focused page is refused clipboard access", async () => {
    await copySecretToClipboard(SECRET);
    clipboard.readText.mockRejectedValue(
      new DOMException("Read permission denied.", "NotAllowedError"),
    );
    await vi.advanceTimersByTimeAsync(60_000);

    await regainFocus();

    expect(clipboard.readText).toHaveBeenCalledTimes(1);
  });
});
