import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, Languages } from "lucide-react";
import {
  displayLocaleOrder,
  localeMetadata,
  useI18n,
  type LocalePreference,
} from "./i18n.js";

export type LanguageMenuProps = {
  /** Compact icon trigger for Topbar, or labeled dropdown button for Settings. */
  readonly variant: "icon" | "button" | "row";
  /** Optional callback notified when the dropdown menu opens or closes. */
  readonly onOpenChange?: (open: boolean) => void;
  /** Extra classes for the icon trigger (e.g. responsive hiding). */
  readonly className?: string;
  /** Icon size in pixels for the icon trigger (default 24 on browsing topbars). */
  readonly iconSize?: number;
};

export function LanguageMenu({ variant, onOpenChange, className, iconSize = 24 }: LanguageMenuProps) {
  const { preference, locale, systemLocale, t, setPreference } = useI18n();
  const currentNative = localeMetadata[locale].nativeName;
  const systemNative = localeMetadata[systemLocale].nativeName;
  const buttonLabel = preference === "system"
    ? t("language.systemWithDetected", { detected: systemNative })
    : currentNative;

  const choose = (next: LocalePreference) => {
    if (next !== preference) setPreference(next);
  };

  return (
    <Menu.Root {...(onOpenChange === undefined ? {} : { onOpenChange })}>
      {variant === "icon" ? (
        <Menu.Trigger
          className={className ?? "studio-chrome-btn"}
          aria-label={t("language.menuAria")}
          title={t("language.switchTitle", { current: currentNative })}
        >
          <Languages size={iconSize} strokeWidth={1.75} aria-hidden="true" />
        </Menu.Trigger>
      ) : variant === "row" ? (
        <Menu.Trigger className="dropdown-item">
          <Languages size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>{t("settings.language.title")}</span>
          <span className="account-menu-value">{currentNative}</span>
          <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
        </Menu.Trigger>
      ) : (
        <Menu.Trigger
          className="studio-btn-secondary studio-lang-select-btn"
          aria-label={t("language.menuAria")}
        >
          <Languages size={13} strokeWidth={1.75} aria-hidden="true" />
          <span>{buttonLabel}</span>
          <ChevronDown size={13} strokeWidth={1.75} className="studio-lang-chevron" aria-hidden="true" />
        </Menu.Trigger>
      )}

      <Menu.Portal>
        <Menu.Positioner className="dropdown-positioner" sideOffset={6} align="end">
          <Menu.Popup className="dropdown-content studio-lang-menu" aria-label={t("language.menuAria")}>
            <Menu.Item
              className="dropdown-item studio-lang-item"
              data-selected={preference === "system" ? "true" : undefined}
              onClick={() => choose("system")}
            >
              <span className="studio-lang-label">
                <span>{t("language.system")}</span>
                <span className="studio-lang-sub">{systemNative}</span>
              </span>
              <span className="studio-lang-check" aria-hidden="true">
                {preference === "system" && <Check size={13} strokeWidth={2} />}
              </span>
            </Menu.Item>

            <div className="dropdown-separator" aria-hidden="true" />

            {displayLocaleOrder.map((code) => {
              const meta = localeMetadata[code];
              const selected = preference === code;
              return (
                <Menu.Item
                  key={code}
                  className="dropdown-item studio-lang-item"
                  data-selected={selected ? "true" : undefined}
                  onClick={() => choose(code)}
                >
                  <span className="studio-lang-label" lang={code}>{meta.nativeName}</span>
                  <span className="studio-lang-check" aria-hidden="true">
                    {selected && <Check size={13} strokeWidth={2} />}
                  </span>
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
