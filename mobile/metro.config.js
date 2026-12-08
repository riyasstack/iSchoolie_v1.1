const http = require("node:http");
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Text rules, formatting and API types are shared with the website.
config.watchFolders = [path.resolve(__dirname, "../web/src/shared")];
config.resolver.nodeModulesPaths = [path.resolve(__dirname, "node_modules")];

// In the browser the app talks to its own origin, as the website does, so it can use the site's
// secure cookies. During development, pass those requests on to the website's server.
const api = new URL(process.env.EXPO_PUBLIC_API_URL || "http://localhost:3000");
config.server.enhanceMiddleware = (metro) => (req, res, next) => {
  if (!req.url.startsWith("/api/")) return metro(req, res, next);
  const headers = { ...req.headers, host: api.host, "x-forwarded-host": req.headers.host };
  const out = http.request({ host: api.hostname, port: api.port || 80, path: req.url, method: req.method, headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  out.on("error", () => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NETWORK", message: `Start the website first: nothing answers at ${api.origin}.` } }));
  });
  req.pipe(out);
};

module.exports = config;
