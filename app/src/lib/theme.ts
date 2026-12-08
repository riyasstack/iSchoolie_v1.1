import { useColorScheme } from "react-native";

/** The website's light and dusk colors. */
const light = { canvas: "#f5f5f7", card: "#ffffff", text: "#1d1d1f", muted: "#6e6e73", line: "#e4e4e7", subtle: "#ececef", link: "#0066cc", button: "#1d1d1f", onButton: "#ffffff", cheer: "#e8590c", share: "#5856d6", danger: "#d70015" };
const dark: typeof light = { canvas: "#161618", card: "#1f1f21", text: "#f5f5f7", muted: "#a1a1a6", line: "#323235", subtle: "#2a2a2d", link: "#2997ff", button: "#f5f5f7", onButton: "#1d1d1f", cheer: "#ff8a4c", share: "#7d7aff", danger: "#ff453a" };

export const BRAND = "#4409dd";
export type Colors = typeof light;
export function useTheme() {
  const isDark = useColorScheme() === "dark";
  return { c: isDark ? dark : light, isDark };
}
