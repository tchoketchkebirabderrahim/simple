"use strict";
/* Accounts, sessions, posts, reactions, comments, follows. Everything here is authorised on the server. */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { promisify } = require("util");
const { q, tx, DATA_DIR } = require("./db");

const scrypt = promisify(crypto.scrypt);
const uuid = () => crypto.randomUUID();
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const nowIso = () => new Date().toISOString();
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status) => new HttpError(status || 400, msg);

/* usernames that belong to the built-in sample creators (data.js) or to the system can't be registered */
let SEED_NAMES = [];
try {
  const win = {}; vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "data.js"), "utf8"), { window: win, console }, { timeout: 2000 });
  SEED_NAMES = (win.SC_DATA.USERS || []).map((u) => u.username).concat(win.SC_DATA.OFFICIAL || []);
} catch (e) { console.warn("[core] could not read sample usernames from data.js:", e.message); }
const RESERVED = new Set(["simplecook", "admin", "support", "me", "explore", "create", "reels", "videos", "login", "signup", "profile", "messages", "api", "root"].concat(SEED_NAMES));

/* ---------------- passwords + sessions ---------------- */
async function hashPassword(pw, salt) { return (await scrypt(pw, salt, 64)).toString("hex"); }
async function checkPassword(pw, user) {
  const a = Buffer.from(await hashPassword(pw, user.pass_salt), "hex"), b = Buffer.from(user.pass_hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const SESSION_DAYS = 30;
function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  q.run("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)", sha(token), userId, Date.now() + SESSION_DAYS * 86400000);
  return token;
}
function userFromToken(token) {
  if (!token) return null;
  const s = q.get("SELECT user_id,expires_at FROM sessions WHERE token_hash=?", sha(token));
  if (!s) return null;
  if (s.expires_at < Date.now()) { q.run("DELETE FROM sessions WHERE token_hash=?", sha(token)); return null; }
  const u = q.get("SELECT * FROM users WHERE id=?", s.user_id);
  return u && !u.banned ? u : null;
}
const destroySession = (token) => token && q.run("DELETE FROM sessions WHERE token_hash=?", sha(token));

/* ---------------- images sent as data: URLs become files ---------------- */
function saveDataUrl(value, userId) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(value || ""));
  if (!m) return null;
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 3 * 1024 * 1024) throw bad("Image is too large.", 413);
  const ext = m[1] === "jpeg" ? "jpg" : m[1];
  const rel = userId + "/" + uuid() + "." + ext;
  const abs = path.join(DATA_DIR, "media", "post-media", rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  return "/media/post-media/" + rel;
}
const ownMedia = (url, userId) => typeof url === "string" && url.startsWith("/media/post-media/" + userId + "/") && !url.includes("..") && /^[\w\-./]+$/.test(url);

/* ---------------- validation ---------------- */
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const strList = (v, n, max) => (Array.isArray(v) ? v : []).map((x) => str(x, max)).filter(Boolean).slice(0, n);
const KEY_RE = /^(recipe|reel|video):[\w.\-]{1,60}$/;
const checkKey = (k) => { if (!KEY_RE.test(String(k))) throw bad("Invalid item."); return String(k); };

function cleanPost(type, d, user) {
  if (!["recipe", "reel", "video"].includes(type)) throw bad("Unknown post type.");
  d = d || {};
  const out = { title: str(d.title, 120) };
  if (out.title.length < 3) throw bad("Give it a title of at least 3 characters.");
  if (d.ph) {
    out.ph = String(d.ph).startsWith("data:") ? saveDataUrl(d.ph, user.id) : (ownMedia(d.ph, user.id) ? d.ph : "");
    if (out.ph === null) throw bad("Unsupported image.");
  }
  out.cats = strList(d.cats, 5, 40); out.tags = strList(d.tags, 8, 40);
  if (d.video) { if (!ownMedia(d.video, user.id)) throw bad("Invalid video."); out.video = d.video; }
  if (type === "recipe") {
    Object.assign(out, {
      prep: Math.min(9999, Math.max(0, parseInt(d.prep, 10) || 0)), cook: Math.min(9999, Math.max(0, parseInt(d.cook, 10) || 0)),
      diff: ["Easy", "Medium", "Hard"].includes(d.diff) ? d.diff : "Easy", serves: Math.min(200, Math.max(1, parseInt(d.serves, 10) || 1)),
      desc: str(d.desc, 500), ing: strList(d.ing, 80, 200), steps: strList(d.steps, 60, 1000), tips: strList(d.tips, 8, 500),
    });
    if (!out.ing.length || !out.steps.length) throw bad("A recipe needs ingredients and steps.");
  } else if (type === "reel") {
    Object.assign(out, { cap: str(d.cap, 500), recipe: str(d.recipe, 60), dur: Math.min(3600, Math.max(0, parseInt(d.dur, 10) || 30)) });
  } else {
    out.desc = str(d.desc, 3000); out.dur = Math.min(86400, Math.max(0, parseInt(d.dur, 10) || 0));
    out.links = (Array.isArray(d.links) ? d.links : []).map((l) => ({ label: str(l && l.label, 60), url: str(l && l.url, 500) })).filter((l) => /^https?:\/\//i.test(l.url)).slice(0, 6);
  }
  return out;
}

/* ---------------- the public shape of a user ---------------- */
const publicUser = (u) => ({ id: u.username, uuid: u.id, username: u.username, name: u.name, bio: u.bio || "", avatar: u.avatar || null, hue: u.hue, createdAt: u.created_at, followers: 0, following: 0, points: 0 });

/* ---------------- everything the browser needs, in the shape api.js expects ---------------- */
function buildState(me) {
  const users = q.all("SELECT * FROM users WHERE banned=0");
  const byId = new Map(users.map((u) => [u.id, u]));
  const name = (id) => (byId.get(id) || {}).username;
  const posts = q.all("SELECT * FROM posts ORDER BY created_at DESC LIMIT 2000").filter((p) => byId.has(p.author_id)).map((p) => {
    const d = JSON.parse(p.data);
    return Object.assign({ likes: 0, dislikes: 0, comments: 0, saves: 0, shares: 0, views: 0, age: 0, source: "community" }, d,
      { type: p.type, id: p.id, _pid: p.id, author: name(p.author_id), createdAt: p.created_at });
  });
  const authorOf = new Map(posts.map((p) => [p.type + ":" + p.id, p.author]));
  const anon = new Map();
  const actor = (uid, key) => {   // other people's private actions are sent as anonymous counts, never as who did them
    if (me && uid === me.id) return me.username;
    if (authorOf.get(key) === name(uid)) return null;   // acting on your own post earns nothing
    if (!anon.has(uid)) anon.set(uid, "~" + anon.size);
    return anon.get(uid);
  };
  const mapRows = (rows, fn) => { const o = {}; rows.forEach((r) => { const a = actor(r.user_id, r.key); if (a && byId.has(r.user_id)) o[a + "|" + r.key] = fn(r); }); return o; };
  const comments = {};
  q.all("SELECT * FROM comments ORDER BY ts LIMIT 20000").forEach((c) => { if (!byId.has(c.user_id)) return; (comments[c.key] = comments[c.key] || []).push({ id: c.id, user: name(c.user_id), text: c.text, ts: c.ts }); });
  const follows = {};
  q.all("SELECT * FROM follows").forEach((f) => { if (byId.has(f.follower_id)) follows[name(f.follower_id) + "|" + f.followee] = 1; });
  return {
    session: me ? me.username : null,
    me: me ? { email: me.email } : null,
    users: users.map(publicUser), posts,
    reactions: mapRows(q.all("SELECT * FROM reactions"), (r) => r.value),
    saves: mapRows(q.all("SELECT * FROM saves"), () => 1),
    shares: mapRows(q.all("SELECT * FROM shares"), () => 1),
    views: mapRows(q.all("SELECT * FROM views"), () => 1),
    comments, follows,
  };
}

/* ---------------- handlers: each gets (ctx, body) and returns JSON-able data ---------------- */
const USERNAME_RE = /^[a-z0-9_.]{3,20}$/, EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const H = {};

H.signup = async (ctx, b) => {
  const username = str(b.username, 20).toLowerCase(), email = str(b.email, 254).toLowerCase(), password = String(b.password || "");
  if (!USERNAME_RE.test(username)) throw bad("Use 3 to 20 letters, numbers, dots or underscores.");
  if (RESERVED.has(username) || q.get("SELECT 1 x FROM users WHERE username=?", username)) throw bad("That username is taken.", 409);
  if (!EMAIL_RE.test(email)) throw bad("Enter a valid email address.");
  if (q.get("SELECT 1 x FROM users WHERE email=?", email)) throw bad("An account with this email already exists.", 409);
  if (password.length < 8 || password.length > 200) throw bad("Use at least 8 characters.");
  const id = uuid(), salt = crypto.randomBytes(16).toString("hex");
  let avatar = null;
  if (b.avatar) avatar = saveDataUrl(b.avatar, id);
  q.run("INSERT INTO users(id,username,email,name,bio,avatar,hue,pass_hash,pass_salt,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    id, username, email, str(b.name, 40) || username, "New on Simple Cook. Cooking something amazing.", avatar, crypto.randomInt(360), await hashPassword(password, salt), salt, Date.now());
  ctx.setSession(createSession(id));
  return { ok: true };
};

H.login = async (ctx, b) => {
  const idf = str(b.identifier, 254).toLowerCase(), password = String(b.password || "");
  const u = q.get("SELECT * FROM users WHERE username=? OR email=?", idf, idf);
  const fail = bad("Incorrect username/email or password.", 401);
  if (!u) { await hashPassword(password, "0".repeat(32)); throw fail; }   // same timing whether or not the account exists
  if (!(await checkPassword(password, u)) || u.banned) throw fail;
  ctx.setSession(createSession(u.id));
  return { ok: true };
};

H.logout = (ctx) => { destroySession(ctx.token); ctx.clearSession(); return { ok: true }; };

H.profile = (ctx, b) => {
  const u = ctx.need(), name = str(b.name, 40), bio = str(b.bio, 300);
  if (b.name !== undefined && name.length < 2) throw bad("Enter a display name.");
  let avatar = u.avatar;
  if (b.avatar) avatar = saveDataUrl(b.avatar, u.id) || avatar;
  q.run("UPDATE users SET name=?, bio=?, avatar=? WHERE id=?", b.name !== undefined ? name : u.name, b.bio !== undefined ? bio : u.bio, avatar, u.id);
  return { ok: true };
};

/* password reset: a 6-digit code by email (needs RESEND_API_KEY); `npm run admin` can always reset by hand */
async function sendMail(to, subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM || "Simple Cook <onboarding@resend.dev>", to: [to], subject, text }) });
  return r.ok;
}
H.passwordRequest = async (ctx, b) => {
  const email = str(b.email, 254).toLowerCase();
  if (!process.env.RESEND_API_KEY) throw bad("Password reset by email isn't set up on this site yet. Ask the site admin to reset it.", 501);
  const u = q.get("SELECT id FROM users WHERE email=?", email);
  if (u) {
    const code = String(crypto.randomInt(100000, 1000000));
    q.run("INSERT OR REPLACE INTO reset_codes(email,code_hash,expires_at,tries) VALUES(?,?,?,0)", email, sha(code), Date.now() + 15 * 60000);
    await sendMail(email, "Your Simple Cook code", "Your password reset code is " + code + ". It expires in 15 minutes. If you didn't ask for it, ignore this email.");
  }
  return { ok: true };   // same answer whether or not the account exists
};
H.passwordComplete = async (ctx, b) => {
  const email = str(b.email, 254).toLowerCase(), code = str(b.code, 10), password = String(b.password || "");
  if (password.length < 8 || password.length > 200) throw bad("Use at least 8 characters.");
  const r = q.get("SELECT * FROM reset_codes WHERE email=?", email);
  const wrong = bad("That code doesn't match or has expired.");
  if (!r || r.expires_at < Date.now() || r.tries >= 5) throw wrong;
  if (sha(code) !== r.code_hash) { q.run("UPDATE reset_codes SET tries=tries+1 WHERE email=?", email); throw wrong; }
  const u = q.get("SELECT id FROM users WHERE email=?", email); if (!u) throw wrong;
  const salt = crypto.randomBytes(16).toString("hex");
  q.run("UPDATE users SET pass_hash=?, pass_salt=? WHERE id=?", await hashPassword(password, salt), salt, u.id);
  q.run("DELETE FROM reset_codes WHERE email=?", email); q.run("DELETE FROM sessions WHERE user_id=?", u.id);
  return { ok: true };
};

H.createPost = (ctx, b) => {
  const u = ctx.need();
  if (q.get("SELECT COUNT(*) n FROM posts WHERE author_id=? AND created_at>?", u.id, Date.now() - 3600000).n >= 30) throw bad("You're posting too fast. Try again later.", 429);
  const data = cleanPost(b.type, b.data, u), id = crypto.randomBytes(7).toString("base64url").replace(/[^A-Za-z0-9]/g, "x"), created = Date.now();
  q.run("INSERT INTO posts(id,type,author_id,data,created_at) VALUES(?,?,?,?,?)", id, b.type, u.id, JSON.stringify(data), created);
  return { item: Object.assign({ likes: 0, dislikes: 0, comments: 0, saves: 0, shares: 0, views: 0, age: 0, source: "community" }, data, { type: b.type, id, _pid: id, author: u.username, createdAt: created }) };
};
H.deletePost = (ctx, b) => {
  const u = ctx.need(), key = checkKey(b.key), [type, id] = key.split(":");
  const p = q.get("SELECT * FROM posts WHERE id=? AND type=? AND author_id=?", id, type, u.id);
  if (!p) throw bad("Not found.", 404);
  tx(() => { q.run("DELETE FROM posts WHERE id=?", id); ["reactions", "saves", "shares", "views", "comments"].forEach((t) => q.run("DELETE FROM " + t + " WHERE key=?", key)); });
  return { ok: true };
};

H.react = (ctx, b) => {
  const u = ctx.need(), key = checkKey(b.key), v = Number(b.value);
  if (v === 0) q.run("DELETE FROM reactions WHERE user_id=? AND key=?", u.id, key);
  else if (v === 1 || v === -1) q.run("INSERT OR REPLACE INTO reactions(user_id,key,value) VALUES(?,?,?)", u.id, key, v);
  else throw bad("Invalid reaction.");
  return { ok: true };
};
H.save = (ctx, b) => { const u = ctx.need(), key = checkKey(b.key); b.on ? q.run("INSERT OR IGNORE INTO saves(user_id,key) VALUES(?,?)", u.id, key) : q.run("DELETE FROM saves WHERE user_id=? AND key=?", u.id, key); return { ok: true }; };
H.view = (ctx, b) => { const u = ctx.user; if (u) q.run("INSERT OR IGNORE INTO views(user_id,key) VALUES(?,?)", u.id, checkKey(b.key)); return { ok: true }; };
H.share = (ctx, b) => { const u = ctx.user; if (u) q.run("INSERT OR IGNORE INTO shares(user_id,key) VALUES(?,?)", u.id, checkKey(b.key)); return { ok: true }; };
H.follow = (ctx, b) => {
  const u = ctx.need(), target = str(b.username, 40).toLowerCase();
  if (!target || target === u.username) throw bad("Invalid user.");
  if (!q.get("SELECT 1 x FROM users WHERE username=?", target) && !SEED_NAMES.includes(target)) throw bad("User not found.", 404);
  b.on ? q.run("INSERT OR IGNORE INTO follows(follower_id,followee) VALUES(?,?)", u.id, target) : q.run("DELETE FROM follows WHERE follower_id=? AND followee=?", u.id, target);
  return { ok: true };
};
H.comment = (ctx, b) => {
  const u = ctx.need(), key = checkKey(b.key), text = str(b.text, 500);
  if (!text) throw bad("Write something first.");
  if (q.get("SELECT COUNT(*) n FROM comments WHERE user_id=? AND ts>?", u.id, Date.now() - 60000).n >= 10) throw bad("Slow down a little.", 429);
  const c = { id: uuid(), user: u.username, text, ts: Date.now() };
  q.run("INSERT INTO comments(id,key,user_id,text,ts) VALUES(?,?,?,?,?)", c.id, key, u.id, text, c.ts);
  return { comment: c };
};
H.report = (ctx, b) => {
  const u = ctx.need(), key = checkKey(b.key);
  if (!["inaccurate_recipe", "wrong_origin", "unsafe_instructions", "other"].includes(b.reason)) throw bad("Choose what is wrong.");
  if (q.get("SELECT 1 x FROM reports WHERE reporter_id=? AND target_id=?", u.id, key)) throw bad("You have already reported this recipe.", 409);
  q.run("INSERT INTO reports(id,reporter_id,target_type,target_id,reason,details,created_at) VALUES(?,?,?,?,?,?,?)", uuid(), u.id, "post", key, b.reason, str(b.details, 1000), Date.now());
  return { ok: true };
};

module.exports = { H, buildState, userFromToken, HttpError, bad, uuid, nowIso, str, sha };
