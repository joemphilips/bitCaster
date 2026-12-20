import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SeedWordGrid } from "@/components/shared/SeedWordGrid";
import { validateWord } from "@/lib/bip39";
import { validSeed } from "@/lib/browserAccountState";
import { PRIMARY_BUTTON } from "./loginButtons";
import type { LoginStepProps } from "./loginMethods";

export function PhraseLoginStep({ busy, replace, onPhrase, initialPhrase }: LoginStepProps) {
  const { t } = useTranslation();
  const [words, setWords] = useState<string[]>(
    () => initialPhrase?.split(" ") ?? Array(12).fill(""),
  );
  const [accepted, accept] = useState(false);
  const invalidWords = words.map((word) => !!word && !validateWord(word));
  const valid = !invalidWords.some(Boolean) && words.every(Boolean) && validSeed(words.join(" "));
  return (
    <div className="space-y-3">
      <SeedWordGrid
        words={words}
        onChange={setWords}
        disabled={busy}
        valid={valid}
        invalidWords={invalidWords}
      />
      {replace && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={accepted} onChange={(e) => accept(e.target.checked)} />
          {t("login.replace")}
        </label>
      )}
      <button
        className={PRIMARY_BUTTON}
        disabled={busy || !valid || (replace && !accepted)}
        onClick={() => onPhrase(words.join(" "))}
      >
        {t("wallet.restoreWallet")}
      </button>
    </div>
  );
}
