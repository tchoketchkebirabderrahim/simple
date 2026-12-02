/* Simple Cook: zero-dependency static server for Railway.
   Serves the site, answers /health, and only exposes public front-end files. */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { PERSISTENT, DATA_DIR, q } = require("./db");
const core = require("./core");
const dm = require("./dm");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT) || 3000;

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".mp4": "video/mp4", ".webm": "video/webm", ".txt": "text/plain; charset=utf-8",
};
const COMPRESS = new Set([".html", ".js", ".css", ".json", ".svg", ".txt"]);
// Never publish server code, package files, docs or dotfiles.
const BLOCKED_TOP = new Set(["server", "node_modules", "docs", "tests", "tools", "scripts", "package.json", "package-lock.json", "railway.json", "readme.md"]);

const SEC = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "SAMEORIGIN",
  "Permissions-Policy": "camera=(self), geolocation=(self), microphone=(self)",
  "Strict-Transport-Security": "max-age=15552000",
};

function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({}, SEC, headers));
  res.end(body);
}

function resolveFile(urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split("?")[0].split("#")[0]); } catch (e) { return null; }
  if (p.includes("\0")) return null;
  if (p === "/" || p === "") p = "/index.html";
  const abs = path.resolve(ROOT, "." + path.posix.normalize(p));
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  const rel = path.relative(ROOT, abs).split(path.sep);
  if (rel.some((s) => s.startsWith(".")) || BLOCKED_TOP.has(rel[0].toLowerCase())) return null;
  return abs;
}


/* ---------------- API plumbing ---------------- */
const IS_PROD = process.env.NODE_ENV === "production" || !!process.env.RAILWAY_ENVIRONMENT;
const COOKIE = "sc_sid";
const parseCookies = (h) => Object.fromEntries(String(h || "").split(";").map((c) => c.trim().split(/=(.*)/s).slice(0, 2)).filter((x) => x[0]));
const hits = new Map();
function rate(key, max, windowMs) {
  const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) return false;
  arr.push(now); hits.set(key, arr); return true;
}
setInterval(() => { const now = Date.now(); hits.forEach((v, k) => { if (!v.length || now - v[v.length - 1] > 3600000) hits.delete(k); }); }, 600000).unref();

function readJson(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > max) { reject(core.bad("Request too large.", 413)); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch (e) { reject(core.bad("Invalid JSON.")); } });
    req.on("error", reject);
  });
}
function json(res, code, body, extra) { send(res, code, JSON.stringify(body), Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, extra)); }

const POST_ROUTES = {
  "/api/signup": [core.H.signup, "signup"], "/api/login": [core.H.login, "login"], "/api/logout": [core.H.logout],
  "/api/profile": [core.H.profile], "/api/password/request": [core.H.passwordRequest, "pw"], "/api/password/complete": [core.H.passwordComplete, "pw"],
  "/api/posts": [core.H.createPost], "/api/posts/delete": [core.H.deletePost], "/api/react": [core.H.react], "/api/save": [core.H.save],
  "/api/view": [core.H.view], "/api/share": [core.H.share], "/api/follow": [core.H.follow], "/api/comment": [core.H.comment], "/api/report": [core.H.report],
};
const LIMITS = { signup: [5, 3600000], login: [10, 900000], pw: [6, 3600000] };

async function handleApi(req, res, url) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const token = parseCookies(req.headers.cookie)[COOKIE] || null;
  const proto = req.headers["x-forwarded-proto"] === "https" || IS_PROD;
  const ctx = {
    req, res, token, ip, user: core.userFromToken(token),
    setSession(t) { ctx.newCookie = `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${proto ? "; Secure" : ""}`; },
    clearSession() { ctx.newCookie = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${proto ? "; Secure" : ""}`; },
    need() { if (!ctx.user) throw core.bad("Please log in first.", 401); return ctx.user; },
  };
  const out = (code, body) => json(res, code, body, ctx.newCookie ? { "Set-Cookie": ctx.newCookie } : undefined);
  try {
    if (!rate("api:" + ip, 600, 60000)) throw core.bad("Too many requests. Try again in a minute.", 429);
    if (req.method === "GET" && url.pathname === "/api/state") return out(200, core.buildState(ctx.user));
    if (req.method === "GET" && url.pathname === "/api/events") {
      const me = ctx.need();
      res.writeHead(200, Object.assign({}, SEC, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" }));
      res.write("retry: 3000\n\n"); dm.addStream(me.id, res); return;
    }
    if (req.method !== "POST") throw core.bad("Not found.", 404);
    // CSRF: browsers can't add this header cross-site without a CORS preflight, which we never allow.
    if (req.headers["x-sc"] !== "1") throw core.bad("Bad request.", 400);
    const origin = req.headers.origin;
    if (origin) { try { if (new URL(origin).host !== req.headers.host) throw 0; } catch (e) { throw core.bad("Bad origin.", 403); } }

    if (url.pathname === "/api/upload") return out(200, await dm.upload(ctx, url));
    const body = await readJson(req, 4 * 1024 * 1024);
    if (url.pathname === "/api/dm/q") return out(200, dm.runQuery(ctx.user && ctx.user.id, body));
    if (url.pathname === "/api/dm/rpc") return out(200, dm.runRpc(ctx.user && ctx.user.id, str(body.name), body.args));
    if (url.pathname === "/api/dm/broadcast") return out(200, dm.broadcast(ctx.need().id, body));
    const route = POST_ROUTES[url.pathname];
    if (!route) throw core.bad("Not found.", 404);
    if (route[1]) { const [max, win] = LIMITS[route[1]]; if (!rate(route[1] + ":" + ip, max, win)) throw core.bad("Too many attempts. Please wait a while and try again.", 429); }
    return out(200, await route[0](ctx, body));
  } catch (e) {
    if (e && e.status) return out(e.status, { error: e.message, data: null });
    console.error("[api]", req.method, url.pathname, e);
    return out(500, { error: "Something went wrong on our side.", data: null });
  }
}
const str = (v) => String(v == null ? "" : v).slice(0, 80);

const server = http.createServer((req, res) => {
  let url; try { url = new URL(req.url, "http://x"); } catch (e) { return send(res, 400, "Bad request"); }
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    let dbOk = true; try { q.get("SELECT 1 x"); } catch (e) { dbOk = false; }
    return json(res, dbOk ? 200 : 503, { ok: dbOk, uptime: Math.round(process.uptime()), persistentStorage: PERSISTENT });
  }
  if (url.pathname.startsWith("/api/")) return handleApi(req, res, url);
  if (url.pathname.startsWith("/media/")) {
    const ctx = { req, res, user: core.userFromToken(parseCookies(req.headers.cookie)[COOKIE]), need() { if (!ctx.user) throw core.bad("Log in first.", 401); return ctx.user; } };
    try { const [, , bucket, ...rest] = url.pathname.split("/"); return dm.serveMedia(ctx, bucket, decodeURIComponent(rest.join("/"))); }
    catch (e) { return send(res, e.status || 500, "Not found", { "Content-Type": "text/plain" }); }
  }
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
  return serveStatic(req, res, url);
});

function serveStatic(req, res, url) {
  const file = resolveFile(url.pathname);
  if (!file) return send(res, 404, "Not found", { "Content-Type": "text/plain" });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "Not found", { "Content-Type": "text/plain" });
    const ext = path.extname(file).toLowerCase(), type = TYPES[ext];
    if (!type) return send(res, 404, "Not found", { "Content-Type": "text/plain" });
    const headers = { "Content-Type": type, "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-cache" : "public, max-age=3600", "Last-Modified": st.mtime.toUTCString(), Vary: "Accept-Encoding" };
    if (req.method === "HEAD") { headers["Content-Length"] = st.size; return send(res, 200, null, headers); }
    const gz = COMPRESS.has(ext) && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    if (gz) headers["Content-Encoding"] = "gzip";
    res.writeHead(200, Object.assign({}, SEC, headers));
    const stream = fs.createReadStream(file);
    stream.on("error", () => res.destroy());
    (gz ? stream.pipe(zlib.createGzip()) : stream).pipe(res);
  });
}

// clean expired sessions / stories / reset codes now and then
setInterval(() => {
  try {
    q.run("DELETE FROM sessions WHERE expires_at<?", Date.now()); q.run("DELETE FROM reset_codes WHERE expires_at<?", Date.now());
    q.run("DELETE FROM stories WHERE expires_at<?", new Date(Date.now() - 86400000).toISOString());
  } catch (e) { console.error("[cleanup]", e.message); }
}, 3600000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log("Simple Cook listening on " + PORT + " | data: " + DATA_DIR + (PERSISTENT ? "" : "  (WARNING: no volume attached, data is lost on every redeploy)"));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
