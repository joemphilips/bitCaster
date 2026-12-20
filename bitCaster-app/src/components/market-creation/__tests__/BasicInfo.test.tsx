import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, expect, vi } from "vitest";
import { BasicInfo } from "../BasicInfo";
import type { WizardStepBasicInfo } from "@/types/market-creation";
import i18n from "@/i18n";
import { MAX_MARKET_CREATION_MATURITY_EPOCH } from "@bitcaster/client-sdk/marketCreationInput";

function futureDate(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().slice(0, 16);
}

function pastDate(): string {
  return "2020-01-01T00:00";
}

const defaultData: WizardStepBasicInfo = {
  imageFile: null,
  title: "",
  categoryTags: [],
  closingDate: "",
};

describe("BasicInfo", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps matching defaults available when the tag request fails", async () => {
    const fetchTags = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const change = vi.fn();
    render(<BasicInfo data={defaultData} onCategoryTagsChange={change} />);
    const input = screen.getByRole("combobox", { name: "Tags" });
    fireEvent.focus(input);
    expect(screen.getAllByRole("option")).toHaveLength(7);
    fireEvent.change(input, { target: { value: "FIna" } });
    expect(screen.getByRole("option", { name: "finance" })).toBeVisible();
    expect(fetchTags).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load tags from other markets.",
    );
    expect(screen.getByRole("option", { name: "finance" })).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).toHaveBeenCalledWith(["fina"]);
    fireEvent.change(input, { target: { value: "金融" } });
    expect(screen.getByRole("option", { name: "finance" })).toBeVisible();
  });

  it("skips selected tags and navigates suggestions without moving focus", async () => {
    const user = userEvent.setup();
    const change = vi.fn();
    render(
      <BasicInfo
        data={{ ...defaultData, categoryTags: ["politics"] }}
        onCategoryTagsChange={change}
      />,
    );
    const input = screen.getByRole("combobox", { name: "Tags" });
    await user.click(input);
    expect(screen.queryByRole("option", { name: "politics" })).toBeNull();
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "sports", selected: true }).id,
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("FIna{ArrowDown}{Enter}");
    expect(change).toHaveBeenCalledWith(["politics", "finance"]);
  });

  it("lists defaults before distinct engine tags with counts", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json([
        { tag: "finance", marketCount: 9 },
        { tag: "finland", marketCount: 5 },
        { tag: "fishing", marketCount: 2 },
      ]),
    );
    render(<BasicInfo data={{ ...defaultData, categoryTags: ["finland"] }} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "fi" } });
    const fishing = await screen.findByRole("option", { name: "fishing" });
    expect(fishing).toHaveAccessibleDescription("2");
    expect(screen.getAllByRole("option")).toEqual([
      screen.getByRole("option", { name: "finance" }),
      fishing,
    ]);
  });

  it("adds suggestions and normalized chips, merges duplicates and caps tags at five", async () => {
    const fetchTags = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json([{ tag: "new york", marketCount: 3 }]));
    const change = vi.fn();
    const renderTags = (categoryTags: string[]) => (
      <BasicInfo data={{ ...defaultData, categoryTags }} onCategoryTagsChange={change} />
    );
    const view = render(renderTags(["a", "b", "c"]));
    const input = screen.getByRole("combobox", { name: "Tags" });
    fireEvent.change(input, { target: { value: "bad\u0001tag" } });
    expect(screen.getByRole("alert")).toHaveTextContent("with visible characters only.");
    fireEvent.change(input, { target: { value: "ＮEW" } });
    await userEvent.setup().click(await screen.findByRole("option", { name: "new york" }));
    expect(String(fetchTags.mock.calls.at(-1)?.[0])).toContain(
      "/api/v1/market-tags?prefix=new&state=All",
    );
    expect(change).toHaveBeenCalledWith(["a", "b", "c", "new york"]);
    view.rerender(renderTags(change.mock.lastCall![0]));
    fireEvent.change(input, { target: { value: " New  York" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change.mock.lastCall![0]).toHaveLength(4);
    fireEvent.change(input, { target: { value: " City  News" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change.mock.lastCall![0]).toEqual(["a", "b", "c", "new york", "city news"]);
    view.rerender(renderTags(change.mock.lastCall![0]));
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute("placeholder", "Up to 5 tags");
    fireEvent.click(screen.getByRole("button", { name: "Remove tag city news" }));
    expect(change.mock.lastCall![0]).toEqual(["a", "b", "c", "new york"]);
  });

  it("renders the Japanese title limit and preserves all pasted characters", async () => {
    try {
      await i18n.changeLanguage("ja");
      const title = "界".repeat(101);
      const data = { ...defaultData, title, closingDate: futureDate() };
      render(<BasicInfo data={{ ...data, categoryTags: ["a", "b", "c", "d", "e"] }} />);
      expect(screen.getByPlaceholderText("タグは最大5個")).toBeDisabled();
      const input = screen.getByRole("textbox", { name: "タイトル" });
      expect(input).toHaveValue(title);
      expect(screen.getByText("101 / 100 文字")).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "タイトルは 100 文字・UTF-8 で 400 バイト以内にしてください。",
      );
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAccessibleDescription(/タイトルは 100 文字/);
      expect(screen.getByRole("button", { name: "次へ" })).toBeDisabled();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("accepts the exact U32 maturity maximum and rejects one second later", () => {
    const data = {
      ...defaultData,
      title: "Future market",
      closingDate: new Date(MAX_MARKET_CREATION_MATURITY_EPOCH * 1000).toISOString(),
    };
    const view = render(<BasicInfo data={data} />);
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    view.rerender(
      <BasicInfo
        data={{
          ...data,
          closingDate: new Date((MAX_MARKET_CREATION_MATURITY_EPOCH + 1) * 1000).toISOString(),
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Choose an end time on or before");
  });

  it("reports incomplete Unicode without confusing it with a character limit", () => {
    render(
      <BasicInfo data={{ ...defaultData, title: "Question \ud800", closingDate: futureDate() }} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("incomplete characters in the title");
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("shows a missing title only after blur and clears the error when corrected", () => {
    const view = render(<BasicInfo data={defaultData} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.blur(screen.getByPlaceholderText("Type title..."));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a market title.");
    view.rerender(<BasicInfo data={{ ...defaultData, title: "日本語の質問" }} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Type title...")).toHaveAttribute("aria-invalid", "false");
  });

  it("explains an end time beyond the oracle's supported range", () => {
    render(
      <BasicInfo
        data={{ ...defaultData, title: "Future market", closingDate: "2200-01-01T00:00" }}
      />,
    );
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Choose an end time on or before");
    expect(screen.getByRole("button", { name: "End Time" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(screen.getByRole("button", { name: "End Time" })).toHaveAccessibleDescription(
      /Choose an end time/,
    );
  });

  it("shows characters when both title limits tie and preserves an over-limit title", () => {
    const onTitleChange = vi.fn();
    const props = { onTitleChange };
    const data = { ...defaultData, title: "🌦".repeat(100), closingDate: futureDate() };
    const view = render(<BasicInfo {...props} data={data} />);
    expect(screen.getByText("100 / 100 characters")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();

    const tooLong = "🌦".repeat(101);
    fireEvent.change(screen.getByPlaceholderText("Type title..."), { target: { value: tooLong } });
    expect(onTitleChange).toHaveBeenCalledWith(tooLong);
    view.rerender(<BasicInfo {...props} data={{ ...data, title: tooLong }} />);
    const input = screen.getByPlaceholderText("Type title...");
    expect(input).toHaveValue(tooLong);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(/100/);
    expect(input).toHaveAccessibleDescription(/100/);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("sends a dropped image through the same thumbnail callback", () => {
    const onThumbnailUpload = vi.fn();
    render(<BasicInfo data={defaultData} onThumbnailUpload={onThumbnailUpload} />);
    const file = new File(["synthetic"], "thumbnail.png", { type: "image/png" });
    fireEvent.drop(screen.getByTestId("market-thumbnail-drop"), {
      dataTransfer: { files: [file] },
    });
    expect(onThumbnailUpload).toHaveBeenCalledWith(file);
  });

  it.each([{ thumbnailLocked: true }, { thumbnailPending: true }])(
    "ignores drops while thumbnail input is unavailable: %j",
    (state) => {
      const onThumbnailUpload = vi.fn();
      render(<BasicInfo data={defaultData} onThumbnailUpload={onThumbnailUpload} {...state} />);
      fireEvent.drop(screen.getByTestId("market-thumbnail-drop"), {
        dataTransfer: { files: [new File(["synthetic"], "image.png")] },
      });
      expect(onThumbnailUpload).not.toHaveBeenCalled();
    },
  );

  it("disables Next when title and closing date are empty", () => {
    render(<BasicInfo data={defaultData} />);
    const nextBtn = screen.getByRole("button", { name: "Next" });
    expect(nextBtn).toBeDisabled();
  });

  it("disables Next when title is present but closing date is empty", () => {
    render(<BasicInfo data={{ ...defaultData, title: "Test Market" }} />);
    const nextBtn = screen.getByRole("button", { name: "Next" });
    expect(nextBtn).toBeDisabled();
  });

  it("disables Next when closing date is in the past", () => {
    render(<BasicInfo data={{ ...defaultData, title: "Test Market", closingDate: pastDate() }} />);
    const nextBtn = screen.getByRole("button", { name: "Next" });
    expect(nextBtn).toBeDisabled();
  });

  it("enables Next when title is present and closing date is in the future", () => {
    render(
      <BasicInfo data={{ ...defaultData, title: "Test Market", closingDate: futureDate() }} />,
    );
    expect(screen.getByText("11 / 100 characters")).toBeVisible();
    const nextBtn = screen.getByRole("button", { name: "Next" });
    expect(nextBtn).toBeEnabled();
  });

  it("renders the End Time picker trigger with placeholder when unset", () => {
    render(<BasicInfo data={defaultData} />);
    const trigger = screen.getByRole("button", { name: "End Time" });
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveTextContent(/select date/i);
  });

  it("calls onTitleChange when title is typed", async () => {
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    render(<BasicInfo data={defaultData} onTitleChange={onTitleChange} />);
    const titleInput = screen.getByPlaceholderText("Type title...");
    await user.type(titleInput, "A");
    expect(onTitleChange).toHaveBeenCalledWith("A");
  });

  it("adds valid pending text before advancing with Next", async () => {
    const user = userEvent.setup();
    const onNext = vi.fn();
    const change = vi.fn();
    render(
      <BasicInfo
        data={{ ...defaultData, title: "Test", closingDate: futureDate() }}
        onNext={onNext}
        onCategoryTagsChange={change}
      />,
    );
    await user.type(screen.getByRole("combobox"), " FIna ");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(change).toHaveBeenCalledWith(["fina"]);
    expect(change).toHaveBeenCalledBefore(onNext);
    expect(onNext).toHaveBeenCalledOnce();
  });
});

describe("thumbnail retention controls", () => {
  it("blocks Next while retention is pending or failed and exposes explicit removal", async () => {
    const onRemove = vi.fn();
    const props = {
      data: { ...defaultData, title: "Test", closingDate: futureDate() },
      onThumbnailRemove: onRemove,
    };
    const view = render(<BasicInfo {...props} thumbnailPending />);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("status")).toBeInTheDocument();
    view.rerender(<BasicInfo {...props} thumbnailError="Image could not be retained" />);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Image could not be retained");
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("shows a rejected file as a neutral notice without a selection to remove or a blocked Next", () => {
    const message = "Image not added. Choose a valid JPEG, PNG, or WebP image, up to 5 MiB.";
    render(
      <BasicInfo
        data={{ ...defaultData, title: "Test", closingDate: futureDate() }}
        onThumbnailRemove={vi.fn()}
        thumbnailRejectionNotice={message}
      />,
    );

    expect(screen.getByText("No image")).toBeInTheDocument();
    // The draft is valid without an image, so the notice is not an error.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(message);
    expect(notice.className).not.toMatch(/text-red/);
    expect(screen.getByRole("button", { name: "Upload image" })).toHaveAccessibleDescription(
      message,
    );
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("states the image limit only in an error that describes the upload control", () => {
    const props = {
      data: { ...defaultData, title: "Test", closingDate: futureDate() },
    };
    const view = render(<BasicInfo {...props} />);
    const upload = screen.getByRole("button", { name: "Upload image" });
    expect(screen.queryByText(/MiB/)).not.toBeInTheDocument();
    expect(upload).not.toHaveAttribute("aria-describedby");

    const message = "Choose a valid JPEG, PNG, or WebP image, up to 5 MiB.";
    view.rerender(<BasicInfo {...props} thumbnailError={message} />);

    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(upload).toHaveAccessibleDescription(message);
  });
});
