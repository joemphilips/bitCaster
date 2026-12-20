import { Trans, useTranslation } from "react-i18next";
import { HelpTip } from "./HelpTip";

/** The "?" explanation that goes next to each visible use of Participation Score. */
export function ParticipationScoreHelp({ testId }: { testId?: string }) {
  const { t, i18n } = useTranslation();
  const prefix = i18n.resolvedLanguage === "ja" ? "/ja" : "";
  return (
    <HelpTip
      label={t("participationScore.helpLabel")}
      content={
        <Trans
          i18nKey="participationScore.help"
          components={{
            docs: (
              <a
                className="underline"
                href={`https://bitcasterdoc.com${prefix}/technical/architecture/trading-model/#participation-score`}
                target="_blank"
                rel="noopener noreferrer"
              />
            ),
          }}
        />
      }
      testId={testId}
    />
  );
}
