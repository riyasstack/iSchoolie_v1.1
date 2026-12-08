import { ScrollViewStyleReset, useServerDocumentContext } from "expo-router/html";
import type { PropsWithChildren } from "react";

/**
 * The web version's HTML shell (Expo Router). It adds a Content-Security-Policy, because the web
 * app keeps its sign-in token in local storage: if a script were ever injected, the policy stops
 * it from running and from sending data anywhere but this site and the iSchoolie server.
 *
 * - Scripts: only this site's bundles, plus Expo Router's one inline line
 *   `globalThis.__EXPO_ROUTER_HYDRATE__=true;`, allowed by its hash. If an Expo upgrade changes
 *   that line, the browser console reports the blocked script with its new hash: update it here.
 * - Styles: inline is needed (React Native Web writes its styles at runtime).
 * - Network and images: this site and EXPO_PUBLIC_API_URL only.
 * Production builds only: the dev server needs eval and its own socket.
 */
const HYDRATE_HASH = "'sha256-67fhrP0+BkBqmgGGXTtgiVO/9EQs3QruYNU/7fnRkI8='";
/**
 * This shell is rendered on the server when a page is requested, where EXPO_PUBLIC_API_URL may not
 * be set (Expo Hosting only passes variables uploaded with `eas deploy --environment`). The app
 * code has it built in from mobile/.env.production, so fall back to that same address. Keep the
 * two equal when the server moves.
 */
const PRODUCTION_API_URL = "https://ischooliev21.vercel.app";

function contentSecurityPolicy(): string {
  const api = new URL(process.env.EXPO_PUBLIC_API_URL || PRODUCTION_API_URL).origin;
  return [
    "default-src 'self'",
    `script-src 'self' ${HYDRATE_HASH}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${api}`,
    "font-src 'self' data:",
    `connect-src 'self' ${api}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

/** Same as Expo Router's built-in shell, plus the policy. `headNodes` and `bodyNodes` carry the
 *  app's script and style tags (Expo SDK 58), so they must stay. */
export default function Root({ children }: PropsWithChildren) {
  const { htmlAttributes, bodyAttributes, headNodes, bodyNodes } = useServerDocumentContext();
  return (
    <html lang="en" {...htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
        {process.env.NODE_ENV === "production" ? <meta httpEquiv="Content-Security-Policy" content={contentSecurityPolicy()} /> : null}
        <meta name="referrer" content="strict-origin-when-cross-origin" />
        <ScrollViewStyleReset />
        {headNodes}
      </head>
      <body {...bodyAttributes}>
        {children}
        {bodyNodes}
      </body>
    </html>
  );
}
