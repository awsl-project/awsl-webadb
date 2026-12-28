import type { DesktopPreferences } from "../components/DesktopSettingsView";

export const DESKTOP_SETTINGS_STORAGE = "webadb.desktop-settings.v1";

export function readStoredPreferences() {
  try {
    return JSON.parse(localStorage.getItem(DESKTOP_SETTINGS_STORAGE) ?? "null") as
      (Partial<DesktopPreferences> & { launcherVersion?: number }) | null;
  } catch {
    return null;
  }
}

export function readAppearance(stored: Partial<DesktopPreferences> | null) {
  return {
    skin: stored?.skin === "one-half" ? "one-half" : "liquid",
    theme: stored?.theme === "dark" || stored?.theme === "light" ? stored.theme : "system",
  } as const;
}
