"use strict";
/* Messages, stories, food map and media. The browser talks to this through SC.dm (backend/railway-adapter.js). */
const fs = require("fs");
const path = require("path");
const { q, tx, DATA_DIR } = require("./db");
const { bad, uuid, nowIso, str, HttpError } = require("./core");

/* ---------------- realtime (Server-Sent Events) ---------------- */
const streams = new Map();   // userId -> Set(res)
function addStream(userId, res) { if (!streams.has(userId)) streams.set(userId, new Set()); streams.get(userId).add(res); res.on("close", () => { const s = streams.get(userId); if (s) { s.delete(res); if (!s.size) streams.delete(userId); } }); }
function emit(userIds, payload) {
  const line = "data: " + JSON.stringify(payload) + "\n\n";
  new Set(userIds).forEach((id) => (streams.get(id) || []).forEach((res) => { try { res.write(line); } catch (e) { /* closed */ } }));
}
setInterval(() => streams.forEach((set) => set.forEach((res) => { try { res.write(": ping\n\n"); } catch (e) { /* closed */ } })), 25000).unref();

const members = (cid) => q.all("SELECT profile_id FROM conversation_members WHERE conversation_id=?", cid).map((r) => r.profile_id);
const isMember = (cid, uid) => !!q.get("SELECT 1 x FROM conversation_members WHERE conversation_id=? AND profile_id=?", cid, uid);
const needMember = (cid, uid) => { if (!isMember(cid, uid)) throw bad("Conversation not found.", 404); };
const userExists = (id) => !!q.get("SELECT 1 x FROM users WHERE id=? AND banned=0", id);
const blocked = (a, b) => !!q.get("SELECT 1 x FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)", a, b, b, a);
const username = (id) => (q.get("SELECT username FROM users WHERE id=?", id) || {}).username;

/* rate limit per user, per action */
const buckets = new Map();
function limit(userId, action, max, windowMs) {
  const k = userId + ":" + action, now = Date.now(), arr = (buckets.get(k) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw bad("Slow down a little.", 429);
  arr.push(now); buckets.set(k, arr);
}

function messageRow(id) {
  const m = q.get("SELECT * FROM messages WHERE id=?", id); if (!m) return null;
  m.message_attachments = q.all("SELECT * FROM message_attachments WHERE message_id=?", id);
  m.message_reactions = q.all("SELECT emoji,profile_id,message_id FROM message_reactions WHERE message_id=?", id);
  return m;
}

function directConversation(me, other) {
  if (other === me || !userExists(other)) throw bad("User not found.", 404);
  if (blocked(me, other)) throw bad("You can't message this person.", 403);
  const key = [me, other].sort().join(":");
  const ex = q.get("SELECT id FROM conversations WHERE direct_key=?", key);
  if (ex) return ex.id;
  const id = uuid(), t = nowIso();
  tx(() => {
    q.run("INSERT INTO conversations(id,is_group,title,created_by,direct_key,last_message_at) VALUES(?,?,?,?,?,?)", id, 0, null, me, key, t);
    q.run("INSERT INTO conversation_members(conversation_id,profile_id,role,last_read_at) VALUES(?,?,?,?)", id, me, "member", t);
    q.run("INSERT INTO conversation_members(conversation_id,profile_id,role,last_read_at) VALUES(?,?,?,?)", id, other, "member", null);
  });
  return id;
}

function sendMessage(me, a) {
  const cid = str(a.p_cid, 64); needMember(cid, me);
  limit(me, "msg", 40, 60000);
  const conv = q.get("SELECT * FROM conversations WHERE id=?", cid);
  if (!conv.is_group) { const other = members(cid).find((x) => x !== me); if (other && blocked(me, other)) throw bad("You can't message this person.", 403); }
  const kind = ["text", "image", "video", "voice", "recipe", "post", "story_reply"].includes(a.p_kind) ? a.p_kind : "text";
  const body = str(a.p_body, 4000);
  let post = null, att = null;
  if (kind === "text" || kind === "story_reply") { if (!body) throw bad("Write a message first."); }
  if (kind === "recipe" || kind === "post") { post = str(a.p_post, 64); if (!q.get("SELECT 1 x FROM posts WHERE id=?", post)) throw bad("That post no longer exists.", 404); }
  if (["image", "video", "voice"].includes(kind)) {
    const x = a.p_attachment || {}, sp = str(x.storage_path, 200);
    if (!sp.startsWith(me + "/") || sp.includes("..") || !fs.existsSync(path.join(DATA_DIR, "media", "chat-media", sp))) throw bad("Attachment not found.");
    att = { kind, storage_path: sp, mime_type: str(x.mime_type, 60), size_bytes: Math.max(0, parseInt(x.size_bytes, 10) || 0), duration_s: x.duration_s ? Math.min(600, parseInt(x.duration_s, 10) || 0) : null };
  }
  let reply = a.p_reply_to ? str(a.p_reply_to, 64) : null;
  if (reply && !q.get("SELECT 1 x FROM messages WHERE id=? AND conversation_id=?", reply, cid)) reply = null;
  const id = uuid(), t = nowIso();
  tx(() => {
    q.run("INSERT INTO messages(id,conversation_id,sender_id,body,kind,reply_to_id,shared_post_id,created_at) VALUES(?,?,?,?,?,?,?,?)", id, cid, me, body || null, kind, reply, post, t);
    if (att) q.run("INSERT INTO message_attachments(id,message_id,kind,storage_path,mime_type,size_bytes,duration_s) VALUES(?,?,?,?,?,?,?)", uuid(), id, att.kind, att.storage_path, att.mime_type, att.size_bytes, att.duration_s);
    q.run("UPDATE conversations SET last_message_at=? WHERE id=?", t, cid);
    q.run("UPDATE conversation_members SET last_read_at=? WHERE conversation_id=? AND profile_id=?", t, cid, me);
    members(cid).filter((x) => x !== me).forEach((x) => q.run("INSERT INTO notifications(id,recipient_id,type,ref,created_at) VALUES(?,?,?,?,?)", uuid(), x, kind === "story_reply" ? "story_reply" : "message", cid, t));
  });
  const row = messageRow(id);
  emit(members(cid), { type: "pg", table: "messages", eventType: "INSERT", new: row });
  return row;
}

function storyVisible(me, s) {
  if (!s || s.expires_at <= nowIso()) return false;
  if (s.author_id === me || s.visibility === "public") return true;
  const au = username(s.author_id);
  return !!au && !!q.get("SELECT 1 x FROM follows WHERE follower_id=? AND followee=?", me, au);
}

/* ---------------- RPCs (named server functions) ---------------- */
const RPC = {
  mark_conversation_read(me, a) {
    const cid = str(a.p_cid, 64); needMember(cid, me); const t = nowIso();
    q.run("UPDATE conversation_members SET last_read_at=? WHERE conversation_id=? AND profile_id=?", t, cid, me);
    q.run("UPDATE notifications SET read_at=? WHERE recipient_id=? AND ref=? AND read_at IS NULL AND type IN ('message','story_reply')", t, me, cid);
    emit(members(cid), { type: "pg", table: "conversation_members", eventType: "UPDATE", new: { conversation_id: cid, profile_id: me, last_read_at: t } });
    return null;
  },
  get_or_create_direct: (me, a) => directConversation(me, str(a.p_other, 64)),
  create_group(me, a) {
    limit(me, "group", 10, 3600000);
    const ids = [...new Set((Array.isArray(a.p_members) ? a.p_members : []).map((x) => str(x, 64)))].filter((x) => x !== me && userExists(x) && !blocked(me, x));
    if (ids.length < 2) throw bad("Pick at least 2 other people.");
    if (ids.length > 49) throw bad("Groups can have up to 50 people.");
    const id = uuid(), t = nowIso();
    tx(() => {
      q.run("INSERT INTO conversations(id,is_group,title,created_by,last_message_at) VALUES(?,?,?,?,?)", id, 1, str(a.p_title, 80) || "Group", me, t);
      q.run("INSERT INTO conversation_members(conversation_id,profile_id,role,last_read_at) VALUES(?,?,?,?)", id, me, "admin", t);
      ids.forEach((x) => q.run("INSERT INTO conversation_members(conversation_id,profile_id,role) VALUES(?,?,?)", id, x, "member"));
    });
    return id;
  },
  send_message: sendMessage,
  delete_message(me, a) {
    const id = str(a.p_mid, 64), m = q.get("SELECT * FROM messages WHERE id=?", id);
    if (!m || m.sender_id !== me) throw bad("You can only delete your own messages.", 403);
    q.run("UPDATE messages SET deleted_at=?, body=NULL WHERE id=?", nowIso(), id);
    const row = messageRow(id); emit(members(m.conversation_id), { type: "pg", table: "messages", eventType: "UPDATE", new: row }); return null;
  },
  toggle_message_reaction(me, a) {
    const id = str(a.p_mid, 64), emoji = str(a.p_emoji, 8), m = q.get("SELECT conversation_id FROM messages WHERE id=?", id);
    if (!m || !emoji) throw bad("Message not found.", 404); needMember(m.conversation_id, me);
    const ex = q.get("SELECT 1 x FROM message_reactions WHERE message_id=? AND profile_id=? AND emoji=?", id, me, emoji);
    if (ex) q.run("DELETE FROM message_reactions WHERE message_id=? AND profile_id=? AND emoji=?", id, me, emoji);
    else q.run("INSERT INTO message_reactions(message_id,profile_id,emoji) VALUES(?,?,?)", id, me, emoji);
    emit(members(m.conversation_id), { type: "pg", table: "message_reactions", eventType: ex ? "DELETE" : "INSERT", new: { message_id: id, profile_id: me, emoji }, old: { message_id: id } });
    return null;
  },
  leave_conversation(me, a) {
    const cid = str(a.p_cid, 64); needMember(cid, me);
    q.run("DELETE FROM conversation_members WHERE conversation_id=? AND profile_id=?", cid, me);
    if (!members(cid).length) q.run("DELETE FROM conversations WHERE id=?", cid);
    return null;
  },
  view_story(me, a) {
    const s = q.get("SELECT * FROM stories WHERE id=?", str(a.p_sid, 64));
    if (storyVisible(me, s) && s.author_id !== me) q.run("INSERT OR IGNORE INTO story_views(story_id,viewer_id) VALUES(?,?)", s.id, me);
    return null;
  },
  set_story_reaction(me, a) {
    const s = q.get("SELECT * FROM stories WHERE id=?", str(a.p_sid, 64)), emoji = str(a.p_emoji, 8);
    if (!storyVisible(me, s) || s.author_id === me || !emoji) throw bad("Story not found.", 404);
    limit(me, "sreact", 30, 60000);
    q.run("INSERT OR REPLACE INTO story_reactions(story_id,profile_id,emoji) VALUES(?,?,?)", s.id, me, emoji);
    q.run("INSERT INTO notifications(id,recipient_id,type,ref,created_at) VALUES(?,?,?,?,?)", uuid(), s.author_id, "story_reaction", s.id, nowIso());
    return null;
  },
  reply_to_story(me, a) {
    const s = q.get("SELECT * FROM stories WHERE id=?", str(a.p_sid, 64));
    if (!storyVisible(me, s) || s.author_id === me) throw bad("Story not found.", 404);
    const cid = directConversation(me, s.author_id);
    sendMessage(me, { p_cid: cid, p_kind: "story_reply", p_body: str(a.p_text, 500) });
    return cid;
  },

  /* food map */
  search_places(me, a) {
    const n = (v, d) => (Number.isFinite(+v) && v !== null ? +v : d);
    const w = n(a.p_west, -180), s = n(a.p_south, -90), e = n(a.p_east, 180), nn = n(a.p_north, 90);
    const where = ["p.lat BETWEEN ? AND ?"], args = [s, nn];
    if (w <= e) { where.push("p.lng BETWEEN ? AND ?"); args.push(w, e); } else { where.push("(p.lng >= ? OR p.lng <= ?)"); args.push(w, e); }
    if (a.p_q) { where.push("LOWER(p.name) LIKE ? ESCAPE '\\'"); args.push("%" + String(a.p_q).toLowerCase().replace(/[\\%_]/g, "\\$&") + "%"); }
    if (a.p_cat) { where.push("p.category_id=?"); args.push(String(a.p_cat)); }
    if (a.p_price) { where.push("p.price_level=?"); args.push(+a.p_price); }
    const rows = q.all(`SELECT p.*, (SELECT ROUND(AVG(rating),2) FROM food_place_reviews r WHERE r.place_id=p.id) rating_avg, (SELECT COUNT(*) FROM food_place_reviews r WHERE r.place_id=p.id) rating_count
      FROM places p WHERE ${where.join(" AND ")} LIMIT ${Math.min(300, Math.max(1, parseInt(a.p_limit, 10) || 300))}`, ...args);
    const minR = a.p_min_rating ? +a.p_min_rating : 0;
    return rows.filter((r) => !minR || (r.rating_count && r.rating_avg >= minR));
  },
  submit_place(me, a) {
    limit(me, "place", 10, 86400000);
    const name = str(a.p_name, 120), lat = Number(a.p_lat), lng = Number(a.p_lng);
    const cats = ["restaurant", "fast-food", "cafe", "bakery", "food-truck", "street-food", "market", "dessert", "ice-cream", "seafood", "grocery", "other"];
    if (name.length < 2) throw bad("Give the place a name.");
    if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) throw bad("Pick the place on the map.");
    const cat = str(a.p_category, 30);
    if (!cat || !/^[a-z-]+$/.test(cat)) throw bad("Choose a category.");
    if (!a.p_ignore_duplicate && q.get("SELECT 1 x FROM places WHERE LOWER(name)=? AND ABS(lat-?)<0.002 AND ABS(lng-?)<0.002", name.toLowerCase(), lat, lng)) throw bad("A place with this name already exists nearby (possible duplicate).");
    const web = str(a.p_website, 300);
    const id = uuid();
    q.run("INSERT INTO places(id,name,category_id,lat,lng,address,city,country,phone,website,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      id, name, cat, lat, lng, str(a.p_address, 200) || null, str(a.p_city, 80) || null, str(a.p_country, 2).toUpperCase() || null, str(a.p_phone, 40) || null, /^https?:\/\//i.test(web) ? web : null, me, nowIso());
    void cats; return id;
  },
};

/* ---------------- table queries (a small, strictly authorised PostgREST-style surface) ---------------- */
const lit = (filters, col) => { const f = (filters || []).find((x) => x[0] === col && (x[1] === "eq" || x[1] === "in")); return f ? [].concat(f[2]) : null; };
function applyFilters(rows, filters) {
  return rows.filter((r) => (filters || []).every(([c, op, v]) => {
    const x = r[c];
    if (op === "eq") return x === v;
    if (op === "in") return Array.isArray(v) && v.includes(x);
    if (op === "lt") return x < v;
    if (op === "gt") return x > v;
    if (op === "is") return v === null ? x == null : x === v;
    return false;
  }));
}

const TABLES = {
  conversation_members: { select(me, f) {
    const mine = q.all("SELECT conversation_id FROM conversation_members WHERE profile_id=?", me).map((r) => r.conversation_id);
    if (!mine.length) return [];
    const want = lit(f, "conversation_id"), ids = want ? want.filter((x) => mine.includes(x)) : mine;
    if (!ids.length) return [];
    const ph = ids.map(() => "?").join(",");
    return q.all(`SELECT * FROM conversation_members WHERE conversation_id IN (${ph})`, ...ids).map((r) => {
      r.conversations = q.get("SELECT id,is_group,title,last_message_at FROM conversations WHERE id=?", r.conversation_id);
      if (r.conversations) r.conversations.is_group = !!r.conversations.is_group;
      return r;
    });
  } },
  messages: { select(me, f) {
    const mine = q.all("SELECT conversation_id FROM conversation_members WHERE profile_id=?", me).map((r) => r.conversation_id);
    const want = lit(f, "conversation_id"), ids = (want ? want.filter((x) => mine.includes(x)) : mine);
    const idEq = lit(f, "id");
    if (!ids.length) return [];
    const ph = ids.map(() => "?").join(","), rows = idEq && idEq.length === 1
      ? q.all(`SELECT * FROM messages WHERE id=? AND conversation_id IN (${ph})`, idEq[0], ...ids)
      : q.all(`SELECT * FROM messages WHERE conversation_id IN (${ph}) ORDER BY created_at DESC LIMIT 2000`, ...ids);
    return rows.map((m) => { m.message_attachments = q.all("SELECT * FROM message_attachments WHERE message_id=?", m.id); m.message_reactions = q.all("SELECT emoji,profile_id,message_id FROM message_reactions WHERE message_id=?", m.id); return m; });
  } },
  notifications: { select: (me) => q.all("SELECT * FROM notifications WHERE recipient_id=? AND read_at IS NULL", me) },
  blocks: { insert(me, v) { const b = str(v.blocked_id, 64); if (!b || b === me || !userExists(b)) throw bad("User not found."); q.run("INSERT OR IGNORE INTO blocks(blocker_id,blocked_id) VALUES(?,?)", me, b); return [{ blocker_id: me, blocked_id: b }]; } },
  reports: { insert(me, v) {
    limit(me, "report", 20, 3600000);
    q.run("INSERT INTO reports(id,reporter_id,target_type,target_id,reason,details,created_at) VALUES(?,?,?,?,?,?,?)", uuid(), me, str(v.target_type, 20) || "other", str(v.target_id, 80), str(v.reason, 40), str(v.details, 500), Date.now()); return [{}];
  } },
  stories: {
    select(me, f) {
      const rows = q.all("SELECT * FROM stories WHERE expires_at>? ORDER BY created_at", nowIso()).filter((s) => storyVisible(me, s));
      rows.forEach((s) => { s.story_views = q.all("SELECT viewer_id FROM story_views WHERE story_id=?", s.id); });
      return rows;
    },
    insert(me, v) {
      limit(me, "story", 20, 86400000);
      const mp = str(v.media_path, 200), kind = v.media_kind === "video" ? "video" : "image";
      if (!mp.startsWith(me + "/stories/") || mp.includes("..") || !fs.existsSync(path.join(DATA_DIR, "media", "post-media", mp))) throw bad("Upload the media first.");
      const id = uuid(), t = new Date(), exp = new Date(t.getTime() + 86400000);
      q.run("INSERT INTO stories(id,author_id,media_path,media_kind,caption,visibility,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)", id, me, mp, kind, str(v.caption, 200) || null, v.visibility === "followers" ? "followers" : "public", t.toISOString(), exp.toISOString());
      return [{ id }];
    },
  },
  story_views: { select(me, f) {
    const sid = (lit(f, "story_id") || [])[0], s = sid && q.get("SELECT author_id FROM stories WHERE id=?", sid);
    return s && s.author_id === me ? q.all("SELECT * FROM story_views WHERE story_id=?", sid) : [];
  } },
  saved_places: {
    select: (me) => q.all("SELECT place_id FROM saved_places WHERE profile_id=?", me),
    insert(me, v) { const p = str(v.place_id, 64); if (!q.get("SELECT 1 x FROM places WHERE id=?", p)) throw bad("Place not found.", 404); q.run("INSERT OR IGNORE INTO saved_places(place_id,profile_id) VALUES(?,?)", p, me); return [{}]; },
    delete(me, f) { const p = (lit(f, "place_id") || [])[0]; if (p) q.run("DELETE FROM saved_places WHERE place_id=? AND profile_id=?", p, me); return []; },
  },
  food_place_reviews: {
    select(me, f) {
      const pid = (lit(f, "place_id") || [])[0]; if (!pid) return [];
      return q.all("SELECT * FROM food_place_reviews WHERE place_id=? ORDER BY created_at DESC LIMIT 100", pid).map((r) => { r.food_review_votes = [{ count: q.get("SELECT COUNT(*) n FROM food_review_votes WHERE review_id=?", r.id).n }]; return r; });
    },
    upsert(me, v) {
      limit(me, "review", 20, 3600000);
      const pid = str(v.place_id, 64), rating = parseInt(v.rating, 10);
      if (!q.get("SELECT 1 x FROM places WHERE id=?", pid)) throw bad("Place not found.", 404);
      if (!(rating >= 1 && rating <= 5)) throw bad("Choose 1 to 5 stars.");
      const ex = q.get("SELECT id FROM food_place_reviews WHERE place_id=? AND author_id=?", pid, me);
      if (ex) q.run("UPDATE food_place_reviews SET rating=?, body=?, created_at=? WHERE id=?", rating, str(v.body, 1000) || null, nowIso(), ex.id);
      else q.run("INSERT INTO food_place_reviews(id,place_id,author_id,rating,body,created_at) VALUES(?,?,?,?,?,?)", uuid(), pid, me, rating, str(v.body, 1000) || null, nowIso());
      return [{}];
    },
  },
  food_review_votes: { insert(me, v) {
    const rid = str(v.review_id, 64), r = q.get("SELECT author_id FROM food_place_reviews WHERE id=?", rid);
    if (!r) throw bad("Review not found.", 404); if (r.author_id === me) throw bad("You can't vote on your own review.");
    q.run("INSERT OR IGNORE INTO food_review_votes(review_id,profile_id) VALUES(?,?)", rid, me); return [{}];
  } },
};

function runQuery(me, b) {
  if (!me) throw bad("Log in first.", 401);
  const t = TABLES[b.table]; if (!t) throw bad("Unknown table.", 400);
  const op = ["select", "insert", "upsert", "delete"].includes(b.op) ? b.op : "select";
  if (!t[op]) throw bad("Not allowed.", 403);
  const filters = Array.isArray(b.filters) ? b.filters.filter((x) => Array.isArray(x) && x.length === 3).slice(0, 12) : [];
  if (op === "insert" || op === "upsert") { const r = t[op](me, b.values || {}); return { data: r, count: null }; }
  if (op === "delete") { t.delete(me, filters); return { data: [], count: null }; }
  let rows = applyFilters(t.select(me, filters), filters);
  (Array.isArray(b.order) ? b.order : []).slice(0, 1).forEach(([col, asc]) => { rows.sort((x, y) => (x[col] < y[col] ? -1 : x[col] > y[col] ? 1 : 0) * (asc ? 1 : -1)); });
  const count = rows.length;
  if (b.limit) rows = rows.slice(0, Math.min(500, Math.max(1, parseInt(b.limit, 10) || 100)));
  return { data: b.head ? null : rows, count };
}

function runRpc(me, name, args) {
  if (!me) throw bad("Log in first.", 401);
  if (!Object.prototype.hasOwnProperty.call(RPC, name)) throw bad("Unknown function.", 404);
  return { data: RPC[name](me, args && typeof args === "object" ? args : {}) };
}

function broadcast(me, b) {
  const m = /^typing-([\w-]{8,64})$/.exec(String(b.channel || ""));
  if (!m || !isMember(m[1], me)) return { ok: false };
  limit(me, "typing", 60, 60000);
  emit(members(m[1]).filter((x) => x !== me), { type: "bc", channel: b.channel, event: "typing", payload: { u: me } });
  return { ok: true };
}

/* ---------------- file upload + media serving ---------------- */
const EXT_TYPE = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", ogg: "audio/ogg" };
const MAX_BYTES = { "chat-media": 25 * 1024 * 1024, "post-media": 60 * 1024 * 1024 };
function sniffOk(ext, h) {
  if (ext === "jpg" || ext === "jpeg") return h[0] === 0xff && h[1] === 0xd8;
  if (ext === "png") return h[0] === 0x89 && h.slice(1, 4).toString() === "PNG";
  if (ext === "webp") return h.slice(0, 4).toString() === "RIFF" && h.slice(8, 12).toString() === "WEBP";
  if (ext === "mp4") return h.slice(4, 8).toString() === "ftyp";
  if (ext === "webm") return h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3;
  if (ext === "ogg") return h.slice(0, 4).toString() === "OggS";
  return false;
}
function upload(ctx, urlObj) {
  const me = ctx.need().id, bucket = urlObj.searchParams.get("bucket"), rel = urlObj.searchParams.get("path") || "";
  if (!MAX_BYTES[bucket]) throw bad("Unknown bucket.");
  const m = /^([0-9a-f-]{36})\/((?:stories|videos)\/)?([0-9a-f-]{8,40})\.([a-z0-9]{2,4})$/.exec(rel);
  if (!m || m[1] !== me || !EXT_TYPE[m[4]]) throw bad("Invalid file name or type.");
  limit(me, "upload", 30, 3600000);
  const declared = Number(ctx.req.headers["content-length"] || 0);
  if (declared > MAX_BYTES[bucket]) throw bad("File is too large.", 413);
  const abs = path.join(DATA_DIR, "media", bucket, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(abs, { flags: "wx" }); let size = 0, head = Buffer.alloc(0), failed = false;
    const fail = (e) => { if (failed) return; failed = true; out.destroy(); ctx.req.unpipe(); fs.rm(abs, { force: true }, () => reject(e)); };
    ctx.req.on("data", (c) => { size += c.length; if (head.length < 16) head = Buffer.concat([head, c]).slice(0, 16); if (size > MAX_BYTES[bucket]) fail(bad("File is too large.", 413)); });
    ctx.req.on("error", fail); out.on("error", fail);
    out.on("finish", () => { if (failed) return; if (!size || !sniffOk(m[4], head)) return fail(bad("That file doesn't look like a valid " + m[4] + ".")); resolve({ data: { path: rel }, error: null }); });
    ctx.req.pipe(out);
  });
}

function serveMedia(ctx, bucket, rel) {
  const { req, res } = ctx;
  if (!MAX_BYTES[bucket] || !/^[0-9a-f-]{36}\/((stories|videos)\/)?[0-9a-f-]{8,40}\.[a-z0-9]{2,4}$/.test(rel)) throw bad("Not found.", 404);
  const ext = rel.split(".").pop(); if (!EXT_TYPE[ext]) throw bad("Not found.", 404);
  if (bucket === "chat-media") {
    const u = ctx.need();
    const ok = rel.startsWith(u.id + "/") || q.get(`SELECT 1 x FROM message_attachments a JOIN messages m ON m.id=a.message_id JOIN conversation_members c ON c.conversation_id=m.conversation_id AND c.profile_id=? WHERE a.storage_path=?`, u.id, rel);
    if (!ok) throw bad("Not found.", 404);
  }
  const abs = path.join(DATA_DIR, "media", bucket, rel);
  let st; try { st = fs.statSync(abs); } catch (e) { throw bad("Not found.", 404); }
  const h = { "Content-Type": EXT_TYPE[ext], "Accept-Ranges": "bytes", "Cache-Control": bucket === "chat-media" ? "private, max-age=300" : "public, max-age=86400", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" };
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  let start = 0, end = st.size - 1, code = 200;
  if (r && (r[1] || r[2])) {
    if (r[1] === "") { start = Math.max(0, st.size - Number(r[2])); } else { start = Number(r[1]); if (r[2]) end = Math.min(end, Number(r[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { "Content-Range": "bytes */" + st.size }); return res.end(); }
    code = 206; h["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
  }
  h["Content-Length"] = end - start + 1;
  res.writeHead(code, h);
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(abs, { start, end }).on("error", () => res.destroy()).pipe(res);
}

module.exports = { runQuery, runRpc, broadcast, upload, serveMedia, addStream, HttpError };
