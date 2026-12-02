"use strict";
/* SQLite database (node:sqlite, built into Node 22.13+). Lives on the Railway Volume so it survives redeploys. */
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.resolve(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, "..", ".data"));
fs.mkdirSync(path.join(DATA_DIR, "media"), { recursive: true });
const PERSISTENT = !!(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH);

const db = new DatabaseSync(path.join(DATA_DIR, "simplecook.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, bio TEXT DEFAULT '',
  avatar TEXT, hue INTEGER DEFAULT 0, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, created_at INTEGER NOT NULL, banned INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reset_codes(email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS posts(id TEXT PRIMARY KEY, type TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reactions(user_id TEXT NOT NULL, key TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(user_id,key));
CREATE TABLE IF NOT EXISTS saves(user_id TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(user_id,key));
CREATE TABLE IF NOT EXISTS shares(user_id TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(user_id,key));
CREATE TABLE IF NOT EXISTS views(user_id TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(user_id,key));
CREATE TABLE IF NOT EXISTS follows(follower_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, followee TEXT NOT NULL, PRIMARY KEY(follower_id,followee));
CREATE TABLE IF NOT EXISTS comments(id TEXT PRIMARY KEY, key TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, text TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS comments_key ON comments(key);
CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, reason TEXT, details TEXT, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, is_group INTEGER NOT NULL DEFAULT 0, title TEXT, created_by TEXT, direct_key TEXT UNIQUE, last_message_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conversation_members(conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, profile_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT DEFAULT 'member', last_read_at TEXT, PRIMARY KEY(conversation_id,profile_id));
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, sender_id TEXT NOT NULL, body TEXT, kind TEXT NOT NULL DEFAULT 'text', reply_to_id TEXT, shared_post_id TEXT, created_at TEXT NOT NULL, deleted_at TEXT);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS message_attachments(id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, kind TEXT, storage_path TEXT, mime_type TEXT, size_bytes INTEGER, duration_s INTEGER);
CREATE TABLE IF NOT EXISTS message_reactions(message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, profile_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,profile_id,emoji));
CREATE TABLE IF NOT EXISTS blocks(blocker_id TEXT NOT NULL, blocked_id TEXT NOT NULL, PRIMARY KEY(blocker_id,blocked_id));
CREATE TABLE IF NOT EXISTS notifications(id TEXT PRIMARY KEY, recipient_id TEXT NOT NULL, type TEXT NOT NULL, ref TEXT, created_at TEXT NOT NULL, read_at TEXT);
CREATE TABLE IF NOT EXISTS stories(id TEXT PRIMARY KEY, author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, media_path TEXT NOT NULL, media_kind TEXT NOT NULL, caption TEXT, visibility TEXT NOT NULL DEFAULT 'public', created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS story_views(story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE, viewer_id TEXT NOT NULL, PRIMARY KEY(story_id,viewer_id));
CREATE TABLE IF NOT EXISTS story_reactions(story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE, profile_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(story_id,profile_id));

CREATE TABLE IF NOT EXISTS places(id TEXT PRIMARY KEY, name TEXT NOT NULL, category_id TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, address TEXT, city TEXT, country TEXT, phone TEXT, website TEXT, opening_hours TEXT, timezone TEXT, price_level INTEGER, created_by TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS places_geo ON places(lat,lng);
CREATE TABLE IF NOT EXISTS food_place_reviews(id TEXT PRIMARY KEY, place_id TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE, author_id TEXT NOT NULL, rating INTEGER NOT NULL, body TEXT, created_at TEXT NOT NULL, UNIQUE(place_id,author_id));
CREATE TABLE IF NOT EXISTS food_review_votes(review_id TEXT NOT NULL REFERENCES food_place_reviews(id) ON DELETE CASCADE, profile_id TEXT NOT NULL, PRIMARY KEY(review_id,profile_id));
CREATE TABLE IF NOT EXISTS saved_places(place_id TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE, profile_id TEXT NOT NULL, PRIMARY KEY(place_id,profile_id));
`);

const q = {
  all: (sql, ...p) => db.prepare(sql).all(...p),
  get: (sql, ...p) => db.prepare(sql).get(...p),
  run: (sql, ...p) => db.prepare(sql).run(...p),
};
function tx(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } }

module.exports = { db, q, tx, DATA_DIR, PERSISTENT };
