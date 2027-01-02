import { ExternalLink, Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import { resolveEnvironmentDestination } from "./environmentDestination";

interface EnvironmentLinkProps {
  className?: string;
  iconClassName?: string;
  onClick?: () => void;
}

/** The desktop menu and the settings list use this plain external link. It carries no current route or wallet state. */
export function EnvironmentLink({
  className,
  iconClassName = "w-4 h-4",
  onClick,
}: EnvironmentLinkProps) {
  const { t } = useTranslation();
  const destination = resolveEnvironmentDestination(
    import.meta.env.VITE_BITCASTER_ENVIRONMENT,
    import.meta.env.VITE_ALTERNATE_ORIGIN,
    typeof window === "undefined" ? "" : window.location.origin,
  );
  if (!destination) return null;

  return (
    <a
      href={destination.href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      onClick={onClick}
    >
      <Globe className={iconClassName} aria-hidden="true" />
      <span>
        {t(destination.environment === "mainnet" ? "nav.goToMainnet" : "nav.goToTestnet")}
      </span>
      <ExternalLink className="w-4 h-4 ml-auto" aria-hidden="true" />
    </a>
  );
}
