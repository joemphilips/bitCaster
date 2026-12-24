// Production server for Azure App Service.
// Mirrors Vite dev proxy (vite.config.ts) so frontend code uses relative URLs everywhere.
import {
  API_HOST_CONTENT_SECURITY_POLICY,
  CONTENT_SECURITY_POLICY,
  OLD_HOST_CONTENT_SECURITY_POLICY,
} from "./content-security-policy.js";
import { captureDeploymentIdentity, deploymentIdentityHandler } from "./deployment-identity.js";
import compression from "compression";
import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const identity = captureDeploymentIdentity(__dirname);
const app = express();
const PORT = process.env.PORT || 8080;
const MINT_URL = process.env.MINT_URL;
const BACKEND_URL = process.env.BACKEND_URL;

app.disable("x-powered-by");
app.use(compression());

const firstHeaderValue = (value) => {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim();
};

// A host move (ADR-048). An old host answers every request with a 307 to the same path and
// query on the target origin, except /sw.js. It forwards nothing to the backend or the mint.
// An API host serves the API paths, and gives every other path the same answer. Both host
// settings are comma-separated lists of host names without a port.
const hostNames = (value) =>
  new Set(
    (value ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
const OLD_HOST_NAMES = hostNames(process.env.OLD_HOST_NAMES);
const API_HOST_NAMES = hostNames(process.env.API_HOST_NAMES);
const TARGET_ORIGIN = process.env.OLD_HOST_TARGET_ORIGIN ?? "";
if (OLD_HOST_NAMES.size + API_HOST_NAMES.size > 0) {
  // Only an exact http or https origin of another host. A path, a trailing slash or an old
  // host as the target is refused.
  const target = URL.parse(TARGET_ORIGIN);
  if (
    !["https:", "http:"].includes(target?.protocol) ||
    target.origin !== TARGET_ORIGIN ||
    OLD_HOST_NAMES.has(target.hostname) ||
    API_HOST_NAMES.has(target.hostname)
  ) {
    throw new Error(
      `OLD_HOST_NAMES or API_HOST_NAMES is set, but OLD_HOST_TARGET_ORIGIN is not the origin of another host: "${TARGET_ORIGIN}".`,
    );
  }
}
// A fully qualified host name ("bitcaster.market.") names the same host.
const requestHost = (req) =>
  firstHeaderValue(req.headers.host)?.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
const isOldHost = (req) => OLD_HOST_NAMES.has(requestHost(req));
const isApiHost = (req) => API_HOST_NAMES.has(requestHost(req));

const oldHost = express.Router();
oldHost.use((_req, res, next) => {
  // No cache keeps the redirect, so that a later change of the target reaches every browser.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", OLD_HOST_CONTENT_SECURITY_POLICY);
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
// A worker update fetch does not follow a redirect. This worker has the URL and the scope of
// the app worker, so a browser with the cached app installs it at its next update check.
oldHost.get("/sw.js", (_req, res) =>
  res.sendFile("retirement-sw.js", { root: __dirname, cacheControl: false }),
);
// The Location is the target origin and a path that starts with "/". Thus a path such as
// "//host" or "/\host" stays on the target host. A request target in absolute form
// ("http://host/path") or "*" goes to the target root.
oldHost.use((req, res) => {
  const path = req.originalUrl.startsWith("/") ? req.originalUrl : "/";
  res.status(307).location(`${TARGET_ORIGIN}${path}`).end();
});
app.use((req, res, next) =>
  isOldHost(req) || (isApiHost(req) && !isPathUnder(req.url, ["/api", "/hubs", "/v1"]))
    ? oldHost(req, res, next)
    : next(),
);

// Security headers
app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    isApiHost(req) ? API_HOST_CONTENT_SECURITY_POLICY : CONTENT_SECURITY_POLICY,
  );
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // The deposit QR scanner reads the camera. Only this origin can use it.
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  next();
});

// Only this server sets the client-address header, and only on a request to the backend
// (/api and /hubs), so that the backend can apply its request limits per client. Other
// requests, such as those to the mint, have no client-address header. The hosting front
// end appends the address of its own peer to X-Forwarded-For. Thus only the rightmost
// element is trustworthy: a browser controls every element to its left. Without a valid
// rightmost element, the backend request has no client-address header.
const CLIENT_ADDRESS_HEADER = "x-bitcaster-client-ip";

// "203.0.113.7:5678" and "[2001:db8::1]:5678" carry a port. Returns [address, IP family].
const withoutPort = (element) => {
  const bracketed = /^\[([^\]]*)\](?::\d{1,5})?$/.exec(element);
  if (bracketed) return [bracketed[1], 6];
  const ipv4 = /^([^:]*):\d{1,5}$/.exec(element);
  if (ipv4) return [ipv4[1], 4];
  return [element, isIP(element)];
};

/** Returns the plain address in the rightmost X-Forwarded-For element, or undefined. */
export const clientAddressFromForwardedFor = (forwardedFor) => {
  const [address, family] = withoutPort((forwardedFor ?? "").split(",").at(-1).trim());
  // A zone index ("fe80::1%eth0") names a front-end interface, not a client.
  return family !== 0 && isIP(address) === family && !address.includes("%") ? address : undefined;
};

const proxyErrorHandler = (err, _req, res) => {
  console.error("Proxy error:", err.message);
  if (!res.headersSent) res.status(502).json({ error: "Bad Gateway" });
};

// The proxy copies the upstream response headers over the headers of this server after this
// hook. On an API host, the hook replaces the upstream policy and type options, so that the
// copied headers keep the API host policy.
const apiHostResponseHeaders = (proxyRes, req) => {
  if (!isApiHost(req)) return;
  proxyRes.headers["content-security-policy"] = API_HOST_CONTENT_SECURITY_POLICY;
  proxyRes.headers["x-content-type-options"] = "nosniff";
  delete proxyRes.headers["content-security-policy-report-only"];
};

const isAzurePublicHost = (host) => host?.endsWith(".azurewebsites.net");

const lastHeaderValue = (value) => {
  const raw = Array.isArray(value) ? value.at(-1) : value;
  return raw?.split(",").at(-1)?.trim().toLowerCase();
};
const forwardedProtos = new Set(["http", "https", "ws", "wss"]);
const browserFacingProto = (req, host) => {
  // The platform front end sets or appends the rightmost element.
  const rightmost = lastHeaderValue(req.headers["x-forwarded-proto"]);
  const forwardedProto = forwardedProtos.has(rightmost) ? rightmost : undefined;
  if (forwardedProto === "wss") return "https";
  if (forwardedProto === "ws") {
    return req.headers["x-arr-ssl"] || isAzurePublicHost(host) ? "https" : "http";
  }
  if (forwardedProto) return forwardedProto;
  if (req.headers["x-arr-ssl"] || isAzurePublicHost(host)) return "https";
  return req.socket.encrypted ? "https" : "http";
};

// Every proxy filter uses this prefix test on the same URL pathname, so that a path under
// /api, /hubs or /v1 reaches its upstream, also with a dot segment such as "/api/.x". A
// glob filter ("/api/**") does not match a dot segment. A URL that cannot be parsed is
// not under a root.
const isPathUnder = (url, roots) => {
  let pathname;
  try {
    pathname = new URL(url ?? "", "http://0.0.0.0").pathname;
  } catch {
    return false;
  }
  return roots.some((root) => pathname === root || pathname.startsWith(`${root}/`));
};
const isBackendPath = (url) => isPathUnder(url, ["/api", "/hubs"]);

// Set the forwarded headers on the incoming request, before a proxy copies its headers.
// A proxy request hook does not run for every request (for example, one with an Expect
// header). The proxy keeps an X-Forwarded-Host that a browser sends, and it adds this
// server's own peer to X-Forwarded-For when that header is absent.
const setForwardedHeaders = (req) => {
  if (!isBackendPath(req.url)) {
    delete req.headers[CLIENT_ADDRESS_HEADER];
    return;
  }
  // Use the frontend request Host, not a client-supplied X-Forwarded-Host.
  // NIP-98 URL binding should reflect the origin the browser actually opened.
  const host = firstHeaderValue(req.headers.host);
  const proto = browserFacingProto(req, host);
  if (host) req.headers["x-forwarded-host"] = host;
  else delete req.headers["x-forwarded-host"];
  req.headers["x-forwarded-proto"] = proto;
  // Node joins repeated X-Forwarded-For lines with ", " in the order received.
  const address = clientAddressFromForwardedFor(req.headers["x-forwarded-for"]);
  if (address) req.headers[CLIENT_ADDRESS_HEADER] = address;
  else delete req.headers[CLIENT_ADDRESS_HEADER];
};

app.use((req, _res, next) => {
  setForwardedHeaders(req);
  next();
});

if (MINT_URL) {
  app.use(
    createProxyMiddleware({
      target: MINT_URL,
      changeOrigin: true,
      pathFilter: (pathname) => isPathUnder(pathname, ["/v1"]),
      on: { error: proxyErrorHandler, proxyRes: apiHostResponseHeaders },
    }),
  );
  console.log(`/v1/* -> ${MINT_URL}`);
}

let hubsProxy;
if (BACKEND_URL) {
  // xfwd:true sets X-Forwarded-{For,Port,Proto,Host} on the upstream request
  // when the incoming request does not have them.
  // The matching engine signs/verifies NIP-98 against the user-facing URL
  // (browser origin); without X-Forwarded-Host the engine reconstructs the URL
  // from its own Host header (which changeOrigin:true rewrites to the backend
  // hostname) and rejects every body-bearing request as "Invalid NIP-98 event".
  // setForwardedHeaders sets the browser-facing host and protocol for /api and
  // /hubs, over HTTP and WebSocket, before these proxies run.
  app.use(
    createProxyMiddleware({
      target: BACKEND_URL,
      changeOrigin: true,
      xfwd: true,
      pathFilter: (pathname) => isPathUnder(pathname, ["/api"]),
      on: { error: proxyErrorHandler, proxyRes: apiHostResponseHeaders },
    }),
  );
  hubsProxy = createProxyMiddleware({
    target: BACKEND_URL,
    changeOrigin: true,
    xfwd: true,
    // The proxy library also listens for upgrades on its own after its first request. This
    // filter keeps that listener from forwarding an upgrade of an old host.
    pathFilter: (pathname, req) => !isOldHost(req) && isPathUnder(pathname, ["/hubs"]),
    ws: true,
    on: { error: proxyErrorHandler, proxyRes: apiHostResponseHeaders },
  });
  app.use(hubsProxy);
  console.log(`/api/* -> ${BACKEND_URL}`);
  console.log(`/hubs/* -> ${BACKEND_URL} (ws)`);
}

app.get("/deployment-identity", deploymentIdentityHandler(identity));

// Block server-side files from being served as static assets
app.use(
  [
    "/server.js",
    "/content-security-policy.js",
    "/deployment-identity.js",
    "/deployment-identity.json",
    "/package.json",
    "/package-lock.json",
    "/retirement-sw.js",
  ],
  (_req, res) => res.status(404).end(),
);
app.use(express.static(__dirname));
// Express 5 route syntax: "/{*path}" also matches "/", where "/*path" needs one segment.
// A relative path with the root option checks dot segments only inside the root. An absolute path
// refuses a dot segment anywhere, for example in a parent directory such as ~/.local.
app.get("/{*path}", (_req, res) => res.sendFile("index.html", { root: __dirname }));

// Express 5 passes a listen error to this callback. Throw it so that the process stops
// with the error, as an unhandled server error event does.
const server = app.listen(PORT, (error) => {
  if (error) throw error;
  console.log(`Listening on port ${PORT}`);
});
if (hubsProxy) {
  // An upgrade request does not pass through the Express middleware. The proxy library
  // adds its own upgrade listener on its first HTTP request, and then its upgrade() does
  // nothing. A prepended listener sets the headers before that listener runs.
  server.prependListener("upgrade", (req, socket, head) => {
    // Only the hub proxy of an app host accepts an upgrade. Close any other upgrade socket.
    if (isOldHost(req) || !isPathUnder(req.url, ["/hubs"])) {
      socket.destroy();
      return;
    }
    setForwardedHeaders(req);
    hubsProxy.upgrade(req, socket, head);
  });
}
