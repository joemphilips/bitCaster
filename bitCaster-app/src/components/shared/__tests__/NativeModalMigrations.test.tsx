import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BackupSecretsReminderModal } from "../BackupSecretsReminderModal";

describe("migrated shared native modals", () => {
  it("routes native cancel to the Nostr backup reminder owner", () => {
    const onDismiss = vi.fn();
    render(<BackupSecretsReminderModal onDismiss={onDismiss} onOpenSettings={vi.fn()} />);

    fireEvent(
      screen.getByRole("dialog", { name: "Back up your Nostr key" }),
      new Event("cancel", { cancelable: true }),
    );

    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("dismisses the Nostr backup reminder only when its layout backdrop is clicked", () => {
    const onDismiss = vi.fn();
    render(<BackupSecretsReminderModal onDismiss={onDismiss} onOpenSettings={vi.fn()} />);

    fireEvent.click(screen.getByRole("heading", { name: "Back up your Nostr key" }));

    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("backup-secrets-reminder-dialog-backdrop"));

    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
