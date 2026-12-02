/* Simple Cook: connects the page to the Simple Cook server (accounts, posts, likes, comments, messages, stories, food map).
   api.js keeps working exactly as before (it reads from Store); this file fills Store from the server and sends every change back. */
(function () {
  "use strict";
  var SC = (window.SC = window.SC || {}), Api = SC.Api, Store = SC.Store;
  SC.backend = { mode: "railway" };
  SC.runtime = SC.runtime || { blobs: {} };
  var HDR = { "Content-Type": "application/json", "X-SC": "1" };
  var fire = function (n, d) { document.dispatchEvent(new CustomEvent(n, { detail: d })); };

  function call(path, body) {
    return fetch(path, { method: "POST", credentials: "same-origin", headers: HDR, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.status = r.status; return j; }); })
      .catch(function () { return { error: "Can't reach Simple Cook. Check your connection.", status: 0 }; });
  }

  /* ---------- load everything the page needs ---------- */
  var lastSession;
  function load() {
    return fetch("/api/state", { credentials: "same-origin", cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("state " + r.status);
      return r.json();
    }).then(function (s) {
      ["users", "posts", "reactions", "saves", "shares", "views", "comments", "follows", "session"].forEach(function (k) { Store.set(k, s[k]); });
      Store.set("profile_overrides", {});
      (s.posts || []).forEach(function (p) { if (p.video) SC.runtime.blobs[p.id] = p.video; });
      Api._invalidate();
      var changed = lastSession !== undefined && lastSession !== s.session;
      lastSession = s.session;
      if (s.session) connect(); else disconnect();
      if (changed) fire("sc:auth");
    });
  }
  Api.init = function () { return load(); };

  /* ---------- a failed write: re-sync from the server and tell the page ---------- */
  function check(r) { if (r && r.error) { load().catch(function () {}).then(function () { fire("sc:rollback"); }); } return r; }

  /* ---------- accounts ---------- */
  Api.signUp = function (d) {
    return call("/api/signup", d).then(function (r) {
      if (r.error) return { error: r.error };
      return load().then(function () { return { user: Api.me() }; });
    });
  };
  Api.login = function (identifier, password) {
    return call("/api/login", { identifier: identifier, password: password }).then(function (r) {
      if (r.error) return { error: r.error };
      return load().then(function () { return { user: Api.me() }; });
    });
  };
  Api.logout = function () { return call("/api/logout").then(function () { return load(); }); };
  Api.updateProfile = function (patch) {
    return call("/api/profile", patch).then(function (r) { if (r.error) { check(r); return Api.me(); } return load().then(function () { return Api.me(); }); });
  };
  Api.requestPasswordReset = function (email) { return call("/api/password/request", { email: email }).then(function (r) { return r.error ? { error: r.error } : { ok: true }; }); };
  Api.completePasswordReset = function (email, code, password) { return call("/api/password/complete", { email: email, code: code, password: password }).then(function (r) { return r.error ? { error: r.error } : { ok: true }; }); };
  Api.accountExists = function () { return false; };

  /* ---------- posts ---------- */
  function uploadFile(bucket, path, file) {
    return fetch("/api/upload?bucket=" + bucket + "&path=" + encodeURIComponent(path), { method: "POST", credentials: "same-origin", headers: { "X-SC": "1", "Content-Type": file.type || "application/octet-stream" }, body: file })
      .then(function (r) { return r.json().catch(function () { return {}; }); }).catch(function () { return { error: "Upload failed. Check your connection." }; });
  }
  var uuid = function () { return crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 3) | 8).toString(16); }); };
  Api.create = function (type, data) {
    var me = Api.me(); if (!me) return Promise.resolve({ error: "Log in to post." });
    data = Object.assign({}, data);
    var file = data._videoFile; delete data._videoFile;
    var up = Promise.resolve();
    if (file) {
      var ext = file.type === "video/mp4" ? "mp4" : file.type === "video/webm" ? "webm" : null;
      if (!ext) return Promise.resolve({ error: "Use an MP4 or WebM video." });
      if (file.size > 60 * 1024 * 1024) return Promise.resolve({ error: "Video is too large (max 60 MB)." });
      var path = me.uuid + "/videos/" + uuid() + "." + ext;
      up = uploadFile("post-media", path, file).then(function (r) { if (r.error) throw new Error(r.error); data.video = "/media/post-media/" + path; });
    }
    return up.then(function () { return call("/api/posts", { type: type, data: data }); }).then(function (r) {
      if (r.error) return { error: r.error };
      var item = r.item; if (item.video) SC.runtime.blobs[item.id] = item.video;
      Store.set("posts", [item].concat(Store.get("posts", []))); Api._invalidate();
      return { item: item, persisted: true };
    }).catch(function (e) { return { error: e.message || "Could not publish." }; });
  };
  Api.remove = function (key) {
    var it = Api.item(key); if (!it || !Api.isOwn(it)) return Promise.resolve(false);
    return call("/api/posts/delete", { key: key }).then(function (r) {
      if (r.error) return false;
      Store.set("posts", Store.get("posts", []).filter(function (p) { return Api.keyOf(p) !== key; })); Api._invalidate(); return true;
    });
  };

  /* ---------- likes, saves, follows, views, shares, comments: instant on screen, then saved ---------- */
  var o = { react: Api.react, toggleSave: Api.toggleSave, toggleFollow: Api.toggleFollow, view: Api.view, share: Api.share, addComment: Api.addComment };
  Api.react = function (key, value) { var v = o.react.call(Api, key, value); if (v !== null) call("/api/react", { key: key, value: v }).then(check); return v; };
  Api.toggleSave = function (key) { var on = o.toggleSave.call(Api, key); if (on !== null) call("/api/save", { key: key, on: on }).then(check); return on; };
  Api.toggleFollow = function (username) { var on = o.toggleFollow.call(Api, username); if (on !== null) call("/api/follow", { username: username, on: on }).then(check); return on; };
  Api.view = function (key) { var n = o.view.call(Api, key); if (n && Api.me()) call("/api/view", { key: key }); return n; };
  Api.share = function (key) { var n = o.share.call(Api, key); if (n && Api.me()) call("/api/share", { key: key }); return n; };
  Api.addComment = function (key, text) { var c = o.addComment.call(Api, key, text); if (c) call("/api/comment", { key: key, text: text }).then(check); return Promise.resolve(c); };
  Api.reportRecipe = function (key, reason, details) {
    if (!Api.me()) return Promise.resolve({ error: "Log in to report a problem." });
    return call("/api/report", { key: key, reason: reason, details: details }).then(function (r) { return r.error ? { error: r.error } : { ok: true, message: "Thanks! Your report was sent to the Simple Cook team." }; });
  };

  /* ---------- live updates: other people's likes/comments/posts show up without a reload ---------- */
  function refresh() { if (document.visibilityState === "visible") load().then(function () { fire("sc:stats"); }).catch(function () {}); }
  setInterval(refresh, 20000);
  document.addEventListener("visibilitychange", refresh);

  /* ---------- realtime stream (messages, typing, read receipts) ---------- */
  var es = null, chans = new Set(), hadError = false;
  function connect() {
    if (es || !window.EventSource) return;
    es = new EventSource("/api/events");
    es.onmessage = function (e) {
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      chans.forEach(function (ch) {
        ch.handlers.forEach(function (h) {
          if (m.type === "pg" && h.type === "postgres_changes" && h.filter && h.filter.table === m.table) h.cb({ eventType: m.eventType, new: m.new || {}, old: m.old || {} });
          else if (m.type === "bc" && h.type === "broadcast" && ch.name === m.channel && h.filter && h.filter.event === m.event) h.cb({ payload: m.payload });
        });
      });
    };
    es.onerror = function () { hadError = true; };
    es.onopen = function () { if (hadError) { hadError = false; fire("sc:reconnect"); } };
  }
  function disconnect() { if (es) { es.close(); es = null; } }

  /* ---------- SC.dm: the small client that messages.js and places.js talk to ---------- */
  function result(j, single) {
    if (j.error) return { data: null, error: { message: j.error }, count: null };
    var d = j.data; if (single && Array.isArray(d)) d = d[0] || null;
    return { data: d === undefined ? null : d, error: null, count: j.count == null ? null : j.count };
  }
  function builder(table) {
    var s = { table: table, op: "select", filters: [], order: null, limit: null, head: false, single: false, values: null };
    var b = {
      select: function (cols, opts) { if (opts && opts.head) s.head = true; return b; },
      eq: function (c, v) { s.filters.push([c, "eq", v]); return b; }, in: function (c, v) { s.filters.push([c, "in", v]); return b; },
      lt: function (c, v) { s.filters.push([c, "lt", v]); return b; }, gt: function (c, v) { s.filters.push([c, "gt", v]); return b; },
      is: function (c, v) { s.filters.push([c, "is", v]); return b; },
      order: function (c, opt) { s.order = [[c, !(opt && opt.ascending === false)]]; return b; }, limit: function (n) { s.limit = n; return b; },
      maybeSingle: function () { s.single = true; return b; }, single: function () { s.single = true; return b; },
      insert: function (v) { s.op = "insert"; s.values = v; return b; }, upsert: function (v) { s.op = "upsert"; s.values = v; return b; }, delete: function () { s.op = "delete"; return b; },
      then: function (res, rej) {
        return call("/api/dm/q", { table: s.table, op: s.op, filters: s.filters, order: s.order, limit: s.limit, head: s.head, values: s.values }).then(function (j) { return result(j, s.single); }).then(res, rej);
      },
    };
    return b;
  }
  function rpc(name, args) {
    var ctl = null;
    var p = {
      abortSignal: function (sig) { ctl = sig; return p; },
      then: function (res, rej) {
        return call("/api/dm/rpc", { name: name, args: args || {} }).then(function (j) { return ctl && ctl.aborted ? { data: null, error: null } : result(j); }).then(res, rej);
      },
    };
    return p;
  }
  function channel(name) {
    var ch = { name: name, handlers: [],
      on: function (type, filter, cb) { ch.handlers.push({ type: type, filter: filter, cb: cb }); return ch; },
      subscribe: function () { chans.add(ch); if (Api.me()) connect(); return ch; },
      send: function (m) { if (m && m.type === "broadcast") call("/api/dm/broadcast", { channel: name, event: m.event, payload: m.payload }); } };
    return ch;
  }
  function bucket(name) {
    return {
      upload: function (path, file) { return uploadFile(name, path, file).then(function (r) { return r.error ? { data: null, error: { message: r.error } } : { data: r.data, error: null }; }); },
      getPublicUrl: function (path) { return { data: { publicUrl: "/media/" + name + "/" + path } }; },
      createSignedUrl: function (path) { return Promise.resolve({ data: { signedUrl: "/media/" + name + "/" + path }, error: null }); },
    };
  }
  SC.dm = { me: function () { var u = Api.me(); return (u && u.uuid) || null; }, from: builder, rpc: rpc, channel: channel, drop: function (ch) { chans.delete(ch); }, bucket: bucket };
})();
