import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { logger } from './utils/logger.js';

let db;

export function initDb() {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  db = new Database(config.dbPath);
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id    INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      username   TEXT,
      first_name TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages (chat_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_user ON messages (chat_id, user_id);

    -- Автопосты привязанного канала в чате обсуждений: связь «сообщение в чате → пост канала».
    -- Комментарии к посту — ответы в ветке с корнем message_id.
    CREATE TABLE IF NOT EXISTS channel_posts (
      chat_id            INTEGER NOT NULL,
      message_id         INTEGER NOT NULL,
      channel_id         INTEGER,
      channel_message_id INTEGER,
      media_group_id     TEXT,
      text               TEXT,
      created_at         INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_posts_post ON channel_posts (channel_id, channel_message_id);

    CREATE TABLE IF NOT EXISTS warns (
      chat_id    INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      count      INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS pending_deletes (
      chat_id    INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      delete_at  INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pending_deletes_time ON pending_deletes (delete_at);

    -- Доверенные пользователи (/wl): мягкая модерация, без банов.
    CREATE TABLE IF NOT EXISTS trusted_users (
      user_id    INTEGER PRIMARY KEY,
      username   TEXT,
      first_name TEXT,
      added_by   INTEGER,
      added_at   INTEGER NOT NULL
    );

    -- Последние известные username/имя каждого автора, даже если его сообщения удалялись.
    -- Нужно, чтобы /wl @username находил id: Bot API не резолвит username пользователя.
    CREATE TABLE IF NOT EXISTS seen_users (
      user_id    INTEGER PRIMARY KEY,
      username   TEXT,
      first_name TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_seen_users_username ON seen_users (username COLLATE NOCASE);
  `);

  migrateMessages();
  trustedIds = new Set(db.prepare(`SELECT user_id FROM trusted_users`).all().map((r) => r.user_id));

  logger.info(`БД инициализирована: ${config.dbPath}`);
  return db;
}

// Колонки messages, добавленные для комментариев на сайте. Старые строки получают NULL
// (counted = 1: всё, что было записано раньше, засчитывалось в статистику).
const MESSAGE_COLUMNS = {
  message_id: 'INTEGER',
  thread_id: 'INTEGER', // message_thread_id: корень ветки (автопост канала) для комментариев
  reply_to_message_id: 'INTEGER',
  sender_chat_id: 'INTEGER', // сообщение от имени канала/чата (анонимный админ, свой канал)
  sender_chat_title: 'TEXT',
  text: 'TEXT', // text или caption
  entities: 'TEXT', // JSON: entities или caption_entities
  media_type: 'TEXT', // photo | video | sticker | ...
  media_file_id: 'TEXT',
  media_group_id: 'TEXT',
  raw: 'TEXT', // JSON всего объекта Message — на случай, если позже понадобится другое поле
  edited_at: 'INTEGER',
  deleted_at: 'INTEGER', // бот удалил сообщение (нарушение в правке)
  counted: 'INTEGER NOT NULL DEFAULT 1', // 1 — учитывается в /top и счётчике новичка
};

function migrateMessages() {
  const existing = new Set(db.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name));
  for (const [name, type] of Object.entries(MESSAGE_COLUMNS)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_msg ON messages (chat_id, message_id);
    CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (chat_id, thread_id);
  `);
}

const MEDIA_TYPES = [
  'photo', 'video', 'animation', 'sticker', 'voice', 'video_note', 'audio', 'document', 'poll', 'location', 'contact', 'dice',
];

/** Тип и file_id вложения (для фото — самый большой размер). */
function mediaOf(message) {
  for (const type of MEDIA_TYPES) {
    const media = message[type];
    if (!media) continue;
    const file = Array.isArray(media) ? media[media.length - 1] : media;
    return { type, fileId: file?.file_id ?? null };
  }
  return { type: null, fileId: null };
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Записывает сообщение чата, прошедшее модерацию.
 * counted = false — сообщение админа/своего канала: хранится для комментариев,
 * но не идёт в /top и счётчик новичка.
 */
export function recordMessage(message, { chatId, counted = true }) {
  const user = message.from ?? {};
  const media = mediaOf(message);
  db.prepare(
    `INSERT INTO messages (
       chat_id, user_id, username, first_name, created_at,
       message_id, thread_id, reply_to_message_id, sender_chat_id, sender_chat_title,
       text, entities, media_type, media_file_id, media_group_id, raw, counted
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id, message_id) DO NOTHING`,
  ).run(
    chatId,
    user.id ?? 0,
    user.username || null,
    user.first_name || null,
    message.date ?? nowSec(),
    message.message_id,
    message.message_thread_id ?? null,
    message.reply_to_message?.message_id ?? null,
    message.sender_chat?.id ?? null,
    message.sender_chat?.title ?? null,
    message.text ?? message.caption ?? null,
    jsonOrNull(message.entities ?? message.caption_entities),
    media.type,
    media.fileId,
    message.media_group_id ?? null,
    JSON.stringify(message),
    counted ? 1 : 0,
  );
}

/** Правка прошла модерацию: обновляет текст. Если исходника нет в базе — записывает его. */
export function recordEdit(message, { chatId }) {
  const media = mediaOf(message);
  const res = db.prepare(
    `UPDATE messages
     SET text = ?, entities = ?, media_type = ?, media_file_id = ?, raw = ?, edited_at = ?
     WHERE chat_id = ? AND message_id = ?`,
  ).run(
    message.text ?? message.caption ?? null,
    jsonOrNull(message.entities ?? message.caption_entities),
    media.type,
    media.fileId,
    JSON.stringify(message),
    message.edit_date ?? nowSec(),
    chatId,
    message.message_id,
  );
  // Сообщение до этого не было в базе (написано до обновления бота) — в статистику не засчитываем.
  if (res.changes === 0) recordMessage(message, { chatId, counted: false });
}

/** Бот удалил сообщение: помечаем, чтобы оно не показывалось на сайте. */
export function markMessageDeleted(chatId, messageId) {
  db.prepare(
    `UPDATE messages SET deleted_at = ? WHERE chat_id = ? AND message_id = ? AND deleted_at IS NULL`,
  ).run(nowSec(), chatId, messageId);
}

/** Автопост канала в чате обсуждений. */
export function recordChannelPost(message, { chatId }) {
  db.prepare(
    `INSERT OR IGNORE INTO channel_posts
       (chat_id, message_id, channel_id, channel_message_id, media_group_id, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    chatId,
    message.message_id,
    message.forward_origin?.chat?.id ?? message.forward_from_chat?.id ?? message.sender_chat?.id ?? null,
    message.forward_origin?.message_id ?? message.forward_from_message_id ?? null,
    message.media_group_id ?? null,
    message.text ?? message.caption ?? null,
    message.date ?? nowSec(),
  );
}

function jsonOrNull(value) {
  return value ? JSON.stringify(value) : null;
}

/**
 * Сколько всего засчитанных сообщений у пользователя (для определения "новичка").
 */
export function getUserMessageCount(chatId, userId) {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM messages WHERE chat_id = ? AND user_id = ? AND counted = 1`)
    .get(chatId, userId);
  return row?.c ?? 0;
}

/**
 * Топ-N пользователей по числу сообщений за последние periodSec секунд.
 */
export function getTop(chatId, periodSec, limit = 10) {
  const since = nowSec() - periodSec;
  return db
    .prepare(
      `SELECT user_id,
              COUNT(*) AS cnt,
              MAX(username) AS username,
              MAX(first_name) AS first_name
       FROM messages
       WHERE chat_id = ? AND created_at >= ? AND counted = 1
       GROUP BY user_id
       ORDER BY cnt DESC
       LIMIT ?`,
    )
    .all(chatId, since, limit);
}

/**
 * Увеличивает счётчик варнов и возвращает новое значение.
 */
export function addWarn(chatId, userId) {
  const ts = nowSec();
  db.prepare(
    `INSERT INTO warns (chat_id, user_id, count, updated_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(chat_id, user_id)
     DO UPDATE SET count = count + 1, updated_at = excluded.updated_at`,
  ).run(chatId, userId, ts);
  return getWarnCount(chatId, userId);
}

export function getWarnCount(chatId, userId) {
  const row = db
    .prepare(`SELECT count FROM warns WHERE chat_id = ? AND user_id = ?`)
    .get(chatId, userId);
  return row?.count ?? 0;
}

export function resetWarns(chatId, userId) {
  db.prepare(`DELETE FROM warns WHERE chat_id = ? AND user_id = ?`).run(chatId, userId);
}

/** Снимает одно предупреждение; возвращает новый счётчик. */
export function removeWarn(chatId, userId) {
  const current = getWarnCount(chatId, userId);
  if (current <= 0) return 0;
  if (current <= 1) {
    resetWarns(chatId, userId);
    return 0;
  }
  db.prepare(
    `UPDATE warns SET count = count - 1, updated_at = ? WHERE chat_id = ? AND user_id = ?`,
  ).run(nowSec(), chatId, userId);
  return getWarnCount(chatId, userId);
}

/** Ставит сообщение бота в очередь на удаление через ttlSec секунд. */
export function scheduleDelete(chatId, messageId, ttlSec) {
  db.prepare(
    `INSERT OR REPLACE INTO pending_deletes (chat_id, message_id, delete_at) VALUES (?, ?, ?)`,
  ).run(chatId, messageId, nowSec() + ttlSec);
}

/** Сообщения, срок удаления которых наступил. */
export function getDueDeletes(limit = 50) {
  return db
    .prepare(
      `SELECT chat_id, message_id FROM pending_deletes WHERE delete_at <= ? ORDER BY delete_at LIMIT ?`,
    )
    .all(nowSec(), limit);
}

export function removePendingDelete(chatId, messageId) {
  db.prepare(`DELETE FROM pending_deletes WHERE chat_id = ? AND message_id = ?`).run(chatId, messageId);
}

// --- Доверенные пользователи (/wl) ---

/** @type {Set<number>} */
let trustedIds = new Set();

export function isTrusted(userId) {
  return userId != null && trustedIds.has(userId);
}

export function addTrusted({ id, username, first_name }, addedBy) {
  db.prepare(
    `INSERT INTO trusted_users (user_id, username, first_name, added_by, added_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       username = COALESCE(excluded.username, username),
       first_name = COALESCE(excluded.first_name, first_name)`,
  ).run(id, username || null, first_name || null, addedBy ?? null, nowSec());
  trustedIds.add(id);
}

/** Возвращает true, если пользователь был в списке. */
export function removeTrusted(userId) {
  const res = db.prepare(`DELETE FROM trusted_users WHERE user_id = ?`).run(userId);
  trustedIds.delete(userId);
  return res.changes > 0;
}

export function listTrusted() {
  return db
    .prepare(
      `SELECT t.user_id, COALESCE(s.username, t.username) AS username,
              COALESCE(s.first_name, t.first_name) AS first_name
       FROM trusted_users t LEFT JOIN seen_users s ON s.user_id = t.user_id
       ORDER BY t.added_at`,
    )
    .all();
}

// --- Известные пользователи (для поиска по username) ---

export function touchUser(user) {
  if (!user?.id) return;
  db.prepare(
    `INSERT INTO seen_users (user_id, username, first_name, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       username = excluded.username, first_name = excluded.first_name, updated_at = excluded.updated_at`,
  ).run(user.id, user.username || null, user.first_name || null, nowSec());
}

/** Последний известный пользователь с таким username (без @, регистр не важен). */
export function findUserByUsername(username) {
  const row = db
    .prepare(
      `SELECT user_id AS id, username, first_name FROM seen_users
       WHERE username = ? COLLATE NOCASE ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(username);
  if (row) return row;
  return db
    .prepare(
      `SELECT user_id AS id, username, first_name FROM messages
       WHERE username = ? COLLATE NOCASE ORDER BY created_at DESC LIMIT 1`,
    )
    .get(username) ?? null;
}

/** Известное имя пользователя по id (для ответа команды). */
export function findUserById(userId) {
  return db
    .prepare(`SELECT user_id AS id, username, first_name FROM seen_users WHERE user_id = ?`)
    .get(userId) ?? null;
}
