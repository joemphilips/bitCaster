interface SeedPhraseWordsProps {
  words: readonly string[];
}

/** Numbered recovery phrase words, for a user who writes them down. Presentation only. */
export function SeedPhraseWords({ words }: SeedPhraseWordsProps) {
  return (
    <div className="grid w-full grid-cols-3 gap-1 p-1 sm:gap-2">
      {words.map((word, i) => (
        <div
          key={i}
          className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-1 py-2 sm:gap-2 sm:px-3 dark:border-slate-600 dark:bg-slate-700/50"
        >
          <span className="w-4 text-right text-xs text-slate-400 dark:text-slate-500">{i + 1}</span>
          <span
            data-testid="seed-word"
            className="font-mono text-xs text-slate-900 sm:text-sm dark:text-white"
          >
            {word}
          </span>
        </div>
      ))}
    </div>
  );
}
