import { afterEach, describe, expect, it, vi } from "vitest";
import { play } from "../motion";

afterEach(() => vi.unstubAllGlobals());

function element() {
  const node = document.createElement("span");
  const animate = vi.fn();
  node.animate = animate as unknown as Element["animate"];
  return { node, animate };
}

describe("play", () => {
  it("plays a movement that changes no layout", () => {
    const { node, animate } = element();

    play(node, "pop");
    play(node, "beat");
    play(node, "shake");

    expect(animate).toHaveBeenCalledTimes(3);
    for (const [frames] of animate.mock.calls)
      for (const frame of frames as Keyframe[])
        expect(Object.keys(frame).filter((key) => key !== "offset")).toEqual(["transform"]);
  });

  it("colours a number green when it rose and red when it fell, and ends in its own colour", () => {
    const { node, animate } = element();

    play(node, "up");
    play(node, "down");

    const [up, down] = animate.mock.calls.map(([frames]) => frames as Keyframe[]);
    expect(up[0].color).toBe("rgb(16 185 129)");
    expect(down[0].color).toBe("rgb(239 68 68)");
    expect(up.at(-1)).toEqual({});
    expect(down.at(-1)).toEqual({});
  });

  it("plays nothing for a user who asked for less motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    }));
    const { node, animate } = element();

    play(node, "pop");

    expect(animate).not.toHaveBeenCalled();
  });

  it("plays nothing without an element, or where the browser cannot play", () => {
    expect(() => play(null, "pop")).not.toThrow();
    expect(() => play(document.createElement("span"), "pop")).not.toThrow();
  });
});
