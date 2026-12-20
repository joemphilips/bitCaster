import type { ComponentType } from "react";
import { Fingerprint, KeyRound, BookOpen } from "lucide-react";
import type { IdentityActionResult } from "@/lib/identityOps";
import { NostrLoginStep } from "./NostrLoginStep";
import { PhraseLoginStep } from "./PhraseLoginStep";
import { PasskeyLoginStep } from "./PasskeyLoginStep";

export interface LoginStepProps {
  initialKey?: string | null;
  initialPhrase?: string;
  reconnect: boolean;
  localOnly?: boolean;
  replace: boolean;
  onPhrase: (phrase: string) => void;
  onKey: (key: { publicKey: string; nsec: string | null }) => Promise<IdentityActionResult | null>;
  login: (
    action: () => Promise<IdentityActionResult | null>,
  ) => Promise<IdentityActionResult | null>;
  /** An identity action of the dialog runs, so the step starts no other action. */
  busy: boolean;
  /** Close the dialog after an action that replaced no stored key. */
  done: () => void;
  /** False keeps the dialog open, for example while a restore writes. */
  setClosable: (closable: boolean) => void;
}

/** What this browser offers to the login methods. */
export interface LoginBrowser {
  readonly passkeys: boolean;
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
  isAvailable: (browser: LoginBrowser) => boolean;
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

/**
 * A passkey restores the key and the seed of a vault (ADR-017, ADR-058). It
 * creates and replaces no secret, so it needs no logout guard. It is not an
 * engine login.
 */
export const PASSKEY_LOGIN_METHOD: LoginMethod = {
  id: "passkey",
  labelKey: "login.methods.passkey",
  titleKey: "login.passkey.title",
  icon: Fingerprint,
  emphasis: "secondary",
  isAvailable: ({ passkeys }) => passkeys,
  Step: PasskeyLoginStep,
};

export const LOGIN_METHODS: readonly LoginMethod[] = [
  NOSTR_LOGIN_METHOD,
  {
    id: "phrase",
    labelKey: "login.methods.phrase",
    titleKey: "login.methods.phrase",
    icon: BookOpen,
    emphasis: "secondary",
    isAvailable: () => true,
    Step: PhraseLoginStep,
  },
  PASSKEY_LOGIN_METHOD,
];
