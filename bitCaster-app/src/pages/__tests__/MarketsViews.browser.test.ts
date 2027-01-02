import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import { useFuturesStore } from "@/stores/futures";
import { MarketsViews } from "../MarketsViews";

vi.mock("../MarketsPage", () => ({
  MarketsPage: () =>
    createElement("div", { "data-testid": "predictions", style: { height: 3000 } }, [
      createElement(
        "div",
        { key: "row", "data-testid": "row", style: { overflowX: "auto", width: 300 } },
        createElement("div", { style: { width: 900 } }, "A row that scrolls to the side"),
      ),
      createElement("input", { key: "slider", type: "range" }),
    ]),
}));
vi.mock("../FuturesPage", () => ({
  FuturesPage: () =>
    createElement("div", { "data-testid": "futures", style: { height: 3000 } }, "Futures"),
}));

let root: Root;
let host: HTMLDivElement;
const view = (name: string) => document.querySelector<HTMLElement>(`[data-testid=${name}]`);
const address = () => view("address")!.textContent;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(path: string, hasFutures = true) {
  useFuturesStore.setState({ markets: hasFutures ? ([{}] as never) : [] });
  root.render(
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement("header", { style: { position: "sticky", top: 0, height: 57 } }),
      createElement(MarketsViews),
      createElement(Link, { to: "/markets?search=new", id: "search" }, "Search"),
      createElement(() =>
        createElement("output", { "data-testid": "address" }, useLocation().pathname),
      ),
    ),
  );
  await expect.poll(() => view("address")).not.toBeNull();
}

/** One finger that moves from the first point to the last one. */
async function swipe(
  points: readonly (readonly [number, number])[],
  { target = view("markets-views")!, pause = 0, end = "pointerup" } = {},
) {
  const fire = (type: string, [clientX, clientY]: readonly [number, number]) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        isPrimary: true,
        clientX,
        clientY,
      }),
    );
  fire("pointerdown", points[0]!);
  for (const point of points.slice(1)) {
    await wait(pause);
    fire("pointermove", point);
  }
  await wait(0);
  return () => fire(end, points.at(-1)!);
}

beforeEach(async () => {
  await page.viewport(390, 740);
  host = document.body.appendChild(document.createElement("div"));
  host.style.setProperty("--shell-header-height", "57px");
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
});

it("brings the other view beside the finger and then opens it at its top", async () => {
  await open("/markets");
  window.scrollTo(0, 1500);
  const release = await swipe([
    [300, 400],
    [250, 400],
    [150, 405],
  ]);
  await expect.poll(() => view("futures")).not.toBeNull();
  const beside = view("futures")!.getBoundingClientRect();
  expect([beside.left, beside.top]).toEqual([240, 57]);
  expect(address()).toBe("/markets");
  release();
  await expect.poll(address).toBe("/futures");
  await expect.poll(() => view("predictions")).toBeNull();
  const opened = view("futures")!.getBoundingClientRect();
  expect([opened.left, opened.top]).toEqual([0, 57]);
  expect(document.documentElement.scrollWidth).toBe(390);

  (
    await swipe([
      [100, 400],
      [180, 400],
      [290, 400],
    ])
  )();
  await expect.poll(address).toBe("/markets");
  await expect.poll(() => view("futures")).toBeNull();
});

it("returns to its place after a short and slow movement, and after a stopped one", async () => {
  await open("/markets");
  const movements = [
    { x: [300, 280, 250], options: { pause: 120 } },
    { x: [300, 200, 100], options: { end: "pointercancel" } },
  ];
  for (const { x, options } of movements) {
    const release = await swipe(
      x.map((at) => [at, 400] as const),
      options,
    );
    await expect.poll(() => view("futures")).not.toBeNull();
    release();
    await expect.poll(() => view("futures")).toBeNull();
    expect(address()).toBe("/markets");
    await expect.poll(() => view("predictions")!.getBoundingClientRect().left).toBeCloseTo(0);
  }
});

it.each([
  { name: "a scroll", x: [300, 260, 150], y: [400, 300, 200] },
  { name: "a movement to the side without a view", x: [100, 200, 300], y: [400, 400, 400] },
  { name: "a movement from the edge", x: [380, 250, 100], y: [400, 400, 400] },
])("does not take $name", async ({ x, y }) => {
  await open("/markets");
  (await swipe(x.map((at, i) => [at, y[i]!] as const)))();
  await wait(300);
  expect(address()).toBe("/markets");
  expect(view("futures")).toBeNull();
});

it("keeps the movement of the first finger when a second one comes", async () => {
  await open("/markets");
  const release = await swipe([
    [300, 400],
    [150, 400],
  ]);
  for (const type of ["pointerdown", "pointermove", "pointerup"])
    view("markets-views")!.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: "touch", isPrimary: false }),
    );
  await wait(300);
  expect(view("futures")!.getBoundingClientRect().left).toBe(240);
  expect(view("futures")!.closest("[inert]")).not.toBeNull();
  release();
  await expect.poll(address).toBe("/futures");
  expect(view("futures")!.closest("[inert]")).toBeNull();
});

it("does not open the other view after another navigation during the slide", async () => {
  await open("/markets");
  (
    await swipe([
      [300, 400],
      [100, 400],
    ])
  )();
  document.getElementById("search")!.click();
  await wait(400);
  expect(address()).toBe("/markets");
  expect(view("futures")).toBeNull();
  expect(view("predictions")!.getBoundingClientRect().left).toBe(0);
});

it("shows the results of a search in place of the Futures view", async () => {
  await open("/futures?search=gold");
  expect(view("predictions")).not.toBeNull();
  expect(view("futures")).toBeNull();
  expect(host.querySelector("nav")).toBeNull();
});

it("leaves the movement to a row that scrolls and to a slider", async () => {
  await open("/markets");
  const points = [
    [300, 20],
    [200, 20],
    [100, 20],
  ] as const;
  for (const target of [view("row")!, host.querySelector("input")!]) {
    (await swipe(points, { target }))();
    await wait(300);
    expect(address()).toBe("/markets");
  }
});

it("does not swipe when no Futures market is open", async () => {
  await open("/markets", false);
  (
    await swipe([
      [300, 400],
      [200, 400],
      [100, 400],
    ])
  )();
  await wait(300);
  expect(address()).toBe("/markets");
});
