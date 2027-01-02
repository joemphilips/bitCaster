import { act, render, renderHook, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMediaQuery } from "../useMediaQuery";

type Listener = () => void;

/** A window that answers each query from a table, and tells its listeners a change. */
function installMatchMedia(matches: Record<string, boolean>) {
  const listeners = new Map<string, Set<Listener>>();
  const matchMedia = vi.fn((query: string) => ({
    get matches() {
      return matches[query] ?? false;
    },
    media: query,
    addEventListener: (_type: string, listener: Listener) => {
      if (!listeners.has(query)) listeners.set(query, new Set());
      listeners.get(query)!.add(listener);
    },
    removeEventListener: (_type: string, listener: Listener) => {
      listeners.get(query)?.delete(listener);
    },
  }));
  Object.defineProperty(window, "matchMedia", { configurable: true, value: matchMedia });
  return {
    set(query: string, value: boolean) {
      matches[query] = value;
      for (const listener of listeners.get(query) ?? []) listener();
    },
    listeners: (query: string) => listeners.get(query)?.size ?? 0,
  };
}

function Probe({ query }: { query: string }) {
  return <output>{String(useMediaQuery(query))}</output>;
}

describe("useMediaQuery", () => {
  // The test setup gives jsdom a window that matches no query.
  const original = Object.getOwnPropertyDescriptor(window, "matchMedia")!;

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", original);
  });

  it("is false in the window of the unit tests, which matches no query", () => {
    expect(renderHook(() => useMediaQuery("(min-width: 1px)")).result.current).toBe(false);
  });

  it("is false in a window that cannot answer", () => {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: undefined });

    const { result, unmount } = renderHook(() => useMediaQuery("(min-width: 1024px)"));

    expect(result.current).toBe(false);
    expect(() => unmount()).not.toThrow();
  });

  it("answers the query of the window", () => {
    installMatchMedia({ "(min-width: 1024px)": true });

    expect(renderHook(() => useMediaQuery("(min-width: 1024px)")).result.current).toBe(true);
    expect(renderHook(() => useMediaQuery("(pointer: coarse)")).result.current).toBe(false);
  });

  it("follows a change of the window", () => {
    const media = installMatchMedia({ "(min-width: 1024px)": false });
    render(<Probe query="(min-width: 1024px)" />);
    expect(screen.getByRole("status")).toHaveTextContent("false");

    act(() => media.set("(min-width: 1024px)", true));
    expect(screen.getByRole("status")).toHaveTextContent("true");

    act(() => media.set("(min-width: 1024px)", false));
    expect(screen.getByRole("status")).toHaveTextContent("false");
  });

  it("listens to the new query after a change, and to nothing after the end", () => {
    const media = installMatchMedia({ a: true, b: false });
    const { rerender, unmount } = render(<Probe query="a" />);
    expect(screen.getByRole("status")).toHaveTextContent("true");
    expect(media.listeners("a")).toBe(1);

    rerender(<Probe query="b" />);
    expect(screen.getByRole("status")).toHaveTextContent("false");
    expect(media.listeners("a")).toBe(0);
    expect(media.listeners("b")).toBe(1);

    unmount();
    expect(media.listeners("b")).toBe(0);
  });

  it("is false on a server, also when a window would match", () => {
    installMatchMedia({ "(min-width: 1024px)": true });

    expect(renderToString(<Probe query="(min-width: 1024px)" />)).toContain("false");
  });
});
