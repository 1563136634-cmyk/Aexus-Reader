import { DEFAULT_THEME, DOMAIN_THEMES } from "../../contracts/ui.generated";

export type ThemePreset = typeof DOMAIN_THEMES[number]["key"];
export type ThemeColorScheme = "light" | "dark";

// Serialized keys and native cycle order come from the Rust domain contract.
export const THEME_PRESETS: readonly ThemePreset[] = DOMAIN_THEMES.map(theme => theme.key);

interface ThemeDefinition {
  label: string;
  englishLabel: string;
  fill: string;
  border: string;
  colorScheme: ThemeColorScheme;
}

// Picker preview pigments and labels describe presentation, not theme surfaces.
const themePresentation = {
  lightWhite: { label: "白色", englishLabel: "Light", fill: "#FFFFFF", border: "#C8CDD6" },
  darkBlack: { label: "暗黑", englishLabel: "Dark", fill: "#222428", border: "#4E535E" },
  softGray: { label: "灰色", englishLabel: "Gray", fill: "#4C4B4E", border: "#6C6B6F" },
  warmParchment: { label: "棕褐色", englishLabel: "Sepia", fill: "#F5EBD6", border: "#CBBCA0" },
  eyeCareGreen: { label: "绿色", englishLabel: "Green", fill: "#CFE3C4", border: "#99B58C" },
} as const satisfies Record<ThemePreset, Omit<ThemeDefinition, "colorScheme">>;

export const THEME_REGISTRY = Object.fromEntries(
  DOMAIN_THEMES.map(theme => [theme.key, {
    ...themePresentation[theme.key],
    colorScheme: theme.isDark ? "dark" : "light",
  }]),
) as Readonly<Record<ThemePreset, Readonly<ThemeDefinition>>>;

// Appearance panels intentionally use a different order from the native cycle command.
export const THEME_OPTIONS = ([
  "lightWhite", "warmParchment", "softGray", "darkBlack", "eyeCareGreen",
] as const).map(preset => ({ preset, ...THEME_REGISTRY[preset] }));

export const DEFAULT_THEME_PRESET: ThemePreset = DEFAULT_THEME;

// These two native-menu IDs are presentation adapters, not persisted Rust aliases.
const menuThemeAliases: Readonly<Record<string, ThemePreset>> = {
  warmpaper: "warmParchment",
  eyegreen: "eyeCareGreen",
};

export function isThemePreset(value: unknown): value is ThemePreset {
  return typeof value === "string" && DOMAIN_THEMES.some(theme => theme.key === value);
}

/** Resolve documented compatibility spellings; unknown values stay unknown. */
export function resolveThemePreset(value: unknown): ThemePreset | undefined {
  if (isThemePreset(value)) return value;
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase().replace(/[-_ ]/g, "");
  if (Object.hasOwn(menuThemeAliases, key)) return menuThemeAliases[key];
  return DOMAIN_THEMES.find(theme => theme.aliases.some(alias => alias === key))?.key;
}

export function requireThemePreset(value: unknown): ThemePreset {
  const preset = resolveThemePreset(value);
  if (!preset) throw new Error("Unknown appearance preset: " + String(value));
  return preset;
}

export function themeColorScheme(preset: ThemePreset): ThemeColorScheme {
  return THEME_REGISTRY[preset].colorScheme;
}

export function isDarkTheme(preset: ThemePreset): boolean {
  return themeColorScheme(preset) === "dark";
}

export function nextThemePreset(preset: ThemePreset): ThemePreset {
  const index = THEME_PRESETS.indexOf(preset);
  if (index < 0) throw new Error("Unknown appearance preset: " + String(preset));
  return THEME_PRESETS[(index + 1) % THEME_PRESETS.length];
}
