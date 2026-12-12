import { useEffect } from "react";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";

interface NumpadProps {
  onPress?: (key: string) => void;
  /** False for a whole-sat amount: the pad has no decimal key. */
  decimal?: boolean;
}

const KEYS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  [".", "0", "backspace"],
];
const WHOLE_KEYS = KEYS.flat().map((key) => (key === "." ? "" : key));

/** True when the event belongs to a text field, which keeps its own keys. */
function isTextEntry(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}

/** A pasted amount: digits with optional thousands separators and one decimal point. */
const PASTED_AMOUNT = /^[\d,]*\.?\d*$/;

export function Numpad({ onPress, decimal = true }: NumpadProps) {
  const { t } = useTranslation();

  // A desktop keyboard types and pastes the same keys as the numpad.
  useEffect(() => {
    if (!onPress) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || isTextEntry(event.target)) return;
      const key = event.key === "Backspace" ? "backspace" : event.key;
      if (key !== "backspace" && (key !== "." || !decimal) && !/^\d$/.test(key)) return;
      event.preventDefault();
      onPress(key);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (isTextEntry(event.target)) return;
      const text = (event.clipboardData?.getData("text") ?? "").trim();
      if (text === "" || !PASTED_AMOUNT.test(text) || (!decimal && text.includes("."))) return;
      event.preventDefault();
      for (const key of text.replaceAll(",", "")) onPress(key);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
    };
  }, [decimal, onPress]);

  return (
    <div className="grid grid-cols-3 gap-1 px-8">
      {(decimal ? KEYS.flat() : WHOLE_KEYS).map((key, i) => {
        if (key === "") {
          return <div key={i} />;
        }

        if (key === "backspace") {
          return (
            <button
              key={i}
              onClick={() => onPress?.("backspace")}
              aria-label={t("deposit.deleteDigit")}
              className="flex items-center justify-center h-14 rounded-lg text-white hover:bg-slate-800 active:bg-slate-700 transition-colors"
            >
              <ChevronLeft className="w-6 h-6" />
            </button>
          );
        }

        return (
          <button
            key={i}
            onClick={() => onPress?.(key)}
            className="flex items-center justify-center h-14 rounded-lg text-xl font-semibold text-white hover:bg-slate-800 active:bg-slate-700 transition-colors"
          >
            {key}
          </button>
        );
      })}
    </div>
  );
}
