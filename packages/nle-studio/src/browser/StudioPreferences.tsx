import { Menu } from "@base-ui/react/menu";
import { Check, Languages, Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";
import { IconButton } from "./common.js";
import { setStudioLocale, studioText } from "./studio-locale.js";
import { getStudioTheme, setStudioTheme, subscribeStudioTheme, type StudioTheme } from "./studio-theme.js";

const languages = [
  { value: "zh-CN", label: "简体中文" },
  { value: "en", label: "English" },
] as const;

export function StudioPreferences({ locale }: { readonly locale: string }) {
  const theme = useSyncExternalStore(subscribeStudioTheme, getStudioTheme);
  const dark = theme === "dark";
  const nextTheme: StudioTheme = dark ? "light" : "dark";
  const ThemeIcon = dark ? Moon : Sun;
  const label = studioText("语言", "Language");
  const selectedLanguage = new Intl.Locale(locale).language;
  const selected = selectedLanguage === "zh" ? "zh-CN" : selectedLanguage;
  return <div className="nle-preference-buttons">
    <IconButton className="nle-preference-trigger" label={dark
      ? studioText("切换为浅色", "Switch to light appearance")
      : studioText("切换为深色", "Switch to dark appearance")}
    onClick={() => setStudioTheme(nextTheme)}><ThemeIcon size={16} strokeWidth={1.7} aria-hidden="true"/></IconButton>
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button nle-preference-trigger" aria-label={label} title={label}>
        <Languages size={16} strokeWidth={1.7} aria-hidden="true"/>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="dropdown-positioner" align="start" sideOffset={6} collisionPadding={10}>
          <Menu.Popup className="dropdown-content dropdown-menu nle-language-menu" aria-label={label}>
            <Menu.RadioGroup value={selected} onValueChange={setStudioLocale}>
              {languages.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick>
                <span lang={option.value}>{option.label}</span>
                <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
              </Menu.RadioItem>)}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  </div>;
}
