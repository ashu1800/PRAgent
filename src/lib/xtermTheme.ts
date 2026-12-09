import type { ITheme } from "@xterm/xterm";

const XTERM_ANSI_VARS = {
  black: "--ui-term-black",
  red: "--ui-term-red",
  green: "--ui-term-green",
  yellow: "--ui-term-yellow",
  blue: "--ui-term-blue",
  magenta: "--ui-term-magenta",
  cyan: "--ui-term-cyan",
  white: "--ui-term-white",
  brightBlack: "--ui-term-bright-black",
  brightRed: "--ui-term-bright-red",
  brightGreen: "--ui-term-bright-green",
  brightYellow: "--ui-term-bright-yellow",
  brightBlue: "--ui-term-bright-blue",
  brightMagenta: "--ui-term-bright-magenta",
  brightCyan: "--ui-term-bright-cyan",
  brightWhite: "--ui-term-bright-white",
} as const;

/** Read canvas + full 16-color ANSI palette from computed theme tokens. */
export function readXtermThemeFromCss(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const theme: ITheme = {
    background: token("--ui-term-bg"),
    foreground: token("--ui-term-fg"),
    cursor: token("--ui-term-cursor"),
    selectionBackground: token("--ui-term-selection"),
  };
  for (const [key, cssVar] of Object.entries(XTERM_ANSI_VARS)) {
    const val = token(cssVar);
    if (val) {
      theme[key as keyof typeof XTERM_ANSI_VARS] = val;
    }
  }
  return theme;
}
