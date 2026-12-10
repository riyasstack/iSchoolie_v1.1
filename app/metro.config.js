const { getDefaultConfig } = require("expo/metro-config");

// Expo's default config understands pnpm workspaces: it watches the whole workspace, so files in
// ../shared (text rules, formatting and API types, imported as @shared/*) are bundled, and their
// own dependencies are found in shared/node_modules. The @shared alias comes from tsconfig.json.
module.exports = getDefaultConfig(__dirname);
