"use strict";
/* Admin tool. On Railway: open the service -> "..." -> Shell (or `railway run npm run admin -- users`).
   npm run admin -- users | reset <username> <new-password> | ban <username> | unban <username> | delete-post <post-id> | reports */
const crypto = require("crypto");
const { q } = require("./db");
const [cmd, a, b] = process.argv.slice(2);
const sha = () => crypto.randomBytes(16).toString("hex");
function usage() { console.log("Usage: npm run admin -- users | reset <username> <new-password> | ban <username> | unban <username> | delete-post <post-id> | reports"); }

if (cmd === "users") q.all("SELECT username,email,created_at,banned FROM users ORDER BY created_at").forEach((u) => console.log(u.username, u.email, new Date(u.created_at).toISOString(), u.banned ? "BANNED" : ""));
else if (cmd === "reset" && a && b) {
  if (b.length < 8) { console.error("Password must be at least 8 characters."); process.exit(1); }
  const u = q.get("SELECT id FROM users WHERE username=?", a.toLowerCase()); if (!u) { console.error("No such user."); process.exit(1); }
  const salt = sha(), hash = crypto.scryptSync(b, salt, 64).toString("hex");
  q.run("UPDATE users SET pass_hash=?, pass_salt=? WHERE id=?", hash, salt, u.id); q.run("DELETE FROM sessions WHERE user_id=?", u.id); console.log("Password changed for", a);
} else if ((cmd === "ban" || cmd === "unban") && a) {
  const r = q.run("UPDATE users SET banned=? WHERE username=?", cmd === "ban" ? 1 : 0, a.toLowerCase());
  if (cmd === "ban") q.run("DELETE FROM sessions WHERE user_id=(SELECT id FROM users WHERE username=?)", a.toLowerCase());
  console.log(r.changes ? cmd + " ok" : "No such user.");
} else if (cmd === "delete-post" && a) { console.log(q.run("DELETE FROM posts WHERE id=?", a).changes ? "deleted" : "No such post."); }
else if (cmd === "reports") q.all("SELECT * FROM reports ORDER BY created_at DESC LIMIT 50").forEach((r) => console.log(new Date(r.created_at).toISOString(), r.target_type, r.target_id, r.reason, r.details || ""));
else usage();
