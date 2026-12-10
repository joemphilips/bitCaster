import type { ComponentType } from "react";
import { KeyRound } from "lucide-react";
import type { IdentityActionResult } from "@/lib/identityOps";
import { NostrLoginStep } from "./NostrLoginStep";

export interface LoginStepProps {
  /**
   * Run one identity action. The dialog first guards the removal of a stored
   * key, and closes after a success. Null: the guard or a newer action
   * stopped this one, so the step shows no error.
   */
  login: (action: () => Promise<IdentityActionResult>) => Promise<IdentityActionResult | null>;
}

/** One entry in the login dialog. A new method is one entry plus its step. */
export interface LoginMethod {
  id: string;
  /** Locale key of the method button. */
  labelKey: string;
  /** Locale key of the step heading. */
  titleKey: string;
  icon: ComponentType<{ className?: string }>;
  /** The look of the method button. Only the main login method is primary. */
  emphasis: "primary" | "secondary";
  /** False hides the method button. */
  isAvailable: () => boolean;
  Step: ComponentType<LoginStepProps>;
}

/** A Nostr key is the account identity (ADR-017), so Nostr is always offered. */
export const NOSTR_LOGIN_METHOD: LoginMethod = {
  id: "nostr",
  labelKey: "login.methods.nostr",
  titleKey: "login.nostr.title",
  icon: KeyRound,
  emphasis: "primary",
  isAvailable: () => true,
  Step: NostrLoginStep,
};

export const LOGIN_METHODS: readonly LoginMethod[] = [NOSTR_LOGIN_METHOD];
