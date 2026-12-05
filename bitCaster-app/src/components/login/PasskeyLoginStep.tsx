import { PasskeyRestore } from "@/components/shared/PasskeyRestore";
import type { LoginStepProps } from "./loginMethods";

/** Restore the key and the seed of a passkey vault (ADR-055). It replaces no stored key. */
export function PasskeyLoginStep({ done, setClosable }: LoginStepProps) {
  return (
    <PasskeyRestore
      labelKey="login.passkey.use"
      onRestored={done}
      onRestoringChange={(restoring) => setClosable(!restoring)}
    />
  );
}
