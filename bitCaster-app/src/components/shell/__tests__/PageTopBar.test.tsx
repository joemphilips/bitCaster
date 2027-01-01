import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { PageTopBar } from "../PageTopBar";

function Path() {
  return <output data-testid="path">{useLocation().pathname}</output>;
}

function renderBar(children?: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={["/list"]}>
      <Routes>
        <Route path="/list" element={<Link to="/page">open</Link>} />
        <Route path="/fallback" element={null} />
        <Route path="/page" element={<PageTopBar fallback="/fallback">{children}</PageTopBar>} />
      </Routes>
      <Path />
    </MemoryRouter>,
  );
}

describe("PageTopBar", () => {
  it("goes to the fallback when this app has no earlier page", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/page"]}>
        <Routes>
          <Route path="/fallback" element={null} />
          <Route path="/page" element={<PageTopBar fallback="/fallback" />} />
        </Routes>
        <Path />
      </MemoryRouter>,
    );
    window.history.replaceState({ idx: 0 }, "");

    await user.click(screen.getByRole("button", { name: "Back" }));

    expect(screen.getByTestId("path")).toHaveTextContent("/fallback");
    window.history.replaceState(null, "");
  });

  it("goes one page back when the page was opened inside this app", async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole("link", { name: "open" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/page");
    // The browser router keeps the position of the page in the history state.
    window.history.replaceState({ idx: 1 }, "");

    await user.click(screen.getByRole("button", { name: "Back" }));

    expect(screen.getByTestId("path")).toHaveTextContent("/list");
    window.history.replaceState(null, "");
  });

  it("puts the actions of the page into one group at the other end", async () => {
    const user = userEvent.setup();
    renderBar(
      <>
        <button type="button">one</button>
        <button type="button">two</button>
      </>,
    );
    await user.click(screen.getByRole("link", { name: "open" }));

    const back = screen.getByRole("button", { name: "Back" });
    expect(back).toHaveClass("md:hidden");
    const group = screen.getByRole("button", { name: "one" }).parentElement!;
    expect(group).toContainElement(screen.getByRole("button", { name: "two" }));
    expect(group).not.toContainElement(back);
    expect(group).toHaveClass("ml-auto");
  });

  it("has no empty group without actions", async () => {
    const user = userEvent.setup();
    const { container } = renderBar();
    await user.click(screen.getByRole("link", { name: "open" }));

    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.querySelector(".ml-auto")).toBeNull();
  });

  it("names the way back in Japanese", () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <MemoryRouter>
          <PageTopBar fallback="/" />
        </MemoryRouter>
      </I18nextProvider>,
    );

    expect(screen.getByRole("button", { name: "戻る" })).toBeInTheDocument();
  });
});
