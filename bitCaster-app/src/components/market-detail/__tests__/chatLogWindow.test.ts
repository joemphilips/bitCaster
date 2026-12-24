import { describe, expect, it } from "vitest";
import { chatLogWindow } from "../ChatLog";

const tenRows = Array.from({ length: 10 }, () => 10);

describe("chatLogWindow", () => {
  it("renders the rows that intersect the visible area and sizes the rest as space", () => {
    // Rows 3 to 5 cover 30 to 60, and the area is 35 to 55.
    expect(chatLogWindow(tenRows, 35, 20, 0)).toEqual({ start: 3, end: 6, before: 30, after: 40 });
  });

  it("extends the rendered rows by the overscan on each side", () => {
    expect(chatLogWindow(tenRows, 35, 20, 10)).toEqual({ start: 2, end: 7, before: 20, after: 30 });
  });

  it("starts at the first row at the top and ends at the last row at the bottom", () => {
    expect(chatLogWindow(tenRows, 0, 25, 0)).toEqual({ start: 0, end: 3, before: 0, after: 70 });
    expect(chatLogWindow(tenRows, 80, 20, 0)).toEqual({
      start: 8,
      end: 10,
      before: 80,
      after: 0,
    });
  });

  it("uses each row height", () => {
    // Offsets 0, 100, 105, 110, 300. The area is 102 to 112.
    expect(chatLogWindow([100, 5, 5, 190, 40], 102, 10, 0)).toEqual({
      start: 1,
      end: 4,
      before: 100,
      after: 40,
    });
  });

  it("renders nothing for no rows or an area below the last row", () => {
    expect(chatLogWindow([], 0, 100, 50)).toEqual({ start: 0, end: 0, before: 0, after: 0 });
    expect(chatLogWindow([10, 10], 100, 10, 0)).toEqual({ start: 2, end: 2, before: 20, after: 0 });
  });
});
