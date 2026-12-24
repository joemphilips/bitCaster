import { useTranslation } from "react-i18next";
import { PasskeyRestore } from "@/components/shared/PasskeyRestore";
import type { LoginStepProps } from "./loginMethods";

/** Restore the key and the seed of a passkey vault. It replaces no stored secret. */
export function PasskeyLoginStep({ busy, done, setClosable }: LoginStepProps) {
  const { t } = useTranslation();
  return (
    <PasskeyRestore
      label={t("login.passkey.use")}
      emphasis="primary"
      disabled={busy}
      onRestored={done}
      onRestoringChange={(restoring) => setClosable(!restoring)}
    />
  );
}
