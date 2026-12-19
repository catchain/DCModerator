import { config } from '../config.js';
import { t } from '../texts.js';
import { isAdmin } from '../admins.js';
import {
  addTrusted, removeTrusted, listTrusted, isTrusted, findUserByUsername, findUserById,
} from '../db.js';
import { mention } from '../moderation/actions.js';

/**
 * /wl, /unwl, /wllist — доверенные пользователи (мягкая модерация, см. pipeline.js).
 * Работают в модерируемом чате, в личке с ботом и в лог-чате (если это группа).
 */

function allowedChat(ctx) {
  const id = ctx.chat?.id;
  return ctx.chat?.type === 'private' || id === config.moderatedChatId || id === config.logChatId;
}

function ensureAdmin(ctx) {
  if (!allowedChat(ctx)) return false;
  if (!isAdmin(ctx.from?.id)) {
    ctx.reply(t('common.admins_only'));
    return false;
  }
  return true;
}

const TG_USER_RE = /^tg:\/\/user\?id=(\d+)$/;

/** Пользователь из упоминания в сообщении бота (запись лога, варн): tg://user?id=... */
function userFromEntities(message) {
  const entities = message?.entities ?? message?.caption_entities ?? [];
  for (const e of entities) {
    if (e.type === 'text_mention' && e.user) return e.user;
    const m = e.type === 'text_link' && e.url?.match(TG_USER_RE);
    if (m) return findUserById(Number(m[1])) ?? { id: Number(m[1]) };
  }
  return null;
}

/** Цель команды: аргумент (id, @username, t.me/username) или reply. */
function resolveTarget(ctx) {
  const arg = ctx.message.text.split(/\s+/)[1]?.trim();
  if (arg) {
    if (/^-?\d+$/.test(arg)) {
      const id = Number(arg);
      return findUserById(id) ?? { id };
    }
    const username = arg.replace(/^@/, '').replace(/^(?:https?:\/\/)?t\.me\//i, '').replace(/\/.*$/, '');
    if (!/^\w{4,32}$/.test(username)) return null;
    return findUserByUsername(username) ?? { notFound: username };
  }

  const reply = ctx.message.reply_to_message;
  if (!reply) return null;
  // Пересланное сообщение (например, запись лога, пересланная в личку).
  const fwdUser = reply.forward_origin?.sender_user ?? reply.forward_from;
  if (fwdUser && !fwdUser.is_bot) return fwdUser;
  if (reply.from && !reply.from.is_bot) return reply.from;
  // Сообщение бота (варн, запись лога): берём упомянутого пользователя.
  return userFromEntities(reply);
}

function label(user) {
  if (user.first_name || user.username) {
    return `${mention(user)} (<code>${user.id}</code>)`;
  }
  return `<code>${user.id}</code>`;
}

/** Ответ на ошибку поиска цели. Возвращает пользователя или null. */
function targetOrReply(ctx) {
  const target = resolveTarget(ctx);
  if (!target) {
    ctx.reply(t('trusted.usage'));
    return null;
  }
  if (target.notFound) {
    ctx.reply(t('trusted.not_found', { username: target.notFound }));
    return null;
  }
  return target;
}

export async function wlCommand(ctx) {
  if (!ensureAdmin(ctx)) return;
  const target = targetOrReply(ctx);
  if (!target) return;
  if (isTrusted(target.id)) {
    return ctx.reply(t('trusted.already', { user: label(target) }), { parse_mode: 'HTML' });
  }
  addTrusted(target, ctx.from.id);
  return ctx.reply(t('trusted.added', { user: label(target) }), { parse_mode: 'HTML' });
}

export async function unwlCommand(ctx) {
  if (!ensureAdmin(ctx)) return;
  const target = targetOrReply(ctx);
  if (!target) return;
  const key = removeTrusted(target.id) ? 'trusted.removed' : 'trusted.not_in_list';
  return ctx.reply(t(key, { user: label(target) }), { parse_mode: 'HTML' });
}

export async function wlListCommand(ctx) {
  if (!ensureAdmin(ctx)) return;
  const rows = listTrusted();
  if (!rows.length) return ctx.reply(t('trusted.list_empty'));
  const lines = rows.map((r, i) => {
    const user = { id: r.user_id, username: r.username, first_name: r.first_name };
    const handle = r.username ? ` @${r.username}` : '';
    return `${i + 1}. ${label(user)}${handle}`;
  });
  return ctx.reply(`${t('trusted.list_title', { count: rows.length })}\n${lines.join('\n')}`, {
    parse_mode: 'HTML',
  });
}

/** Кнопка «В вайтлист» под записью лога об удалении за ссылку в био. */
export async function trustLogCallback(ctx) {
  if (ctx.chat?.id !== config.logChatId) return;
  if (!isAdmin(ctx.from?.id)) {
    return ctx.answerCbQuery(t('common.admins_only'), { show_alert: true });
  }
  const userId = Number(ctx.callbackQuery.data.split(':')[1]);
  const user = findUserById(userId) ?? { id: userId };
  addTrusted(user, ctx.from.id);
  await ctx.answerCbQuery(t('trusted.added_short'));
  try {
    await ctx.editMessageReplyMarkup({
      inline_keyboard: [[{ text: t('log.trusted_from_log'), callback_data: 'noop' }]],
    });
  } catch {
    // Сообщение могло быть уже изменено — не важно.
  }
}
