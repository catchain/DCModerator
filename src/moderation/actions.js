import { config } from '../config.js';
import { t } from '../texts.js';
import { logger } from '../utils/logger.js';
import { addWarn, resetWarns, scheduleDelete, markMessageDeleted } from '../db.js';
import { clearFlood } from './flood.js';
import { isStaticAdmin } from '../admins.js';

function escapeHtml(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * HTML-упоминание пользователя для отправки в чат/лог.
 */
export function mention(user) {
  if (!user) return t('common.no_username');
  const name = escapeHtml(user.first_name || user.username || t('common.no_username'));
  return `<a href="tg://user?id=${user.id}">${name}</a>`;
}

/**
 * HTML-подпись канала/чата (sender_chat) для лога: название, ссылка и id.
 */
export function chatMention(chat) {
  const title = escapeHtml(chat.title || chat.username || t('common.no_username'));
  const name = chat.username ? `<a href="https://t.me/${chat.username}">${title}</a>` : title;
  return `${name} (<code>${chat.id}</code>)`;
}

export async function safeDelete(ctx) {
  try {
    await ctx.deleteMessage();
    // Правка с нарушением: оригинал уже в базе, скрываем его с сайта.
    if (ctx.msg?.message_id) markMessageDeleted(ctx.chat.id, ctx.msg.message_id);
    return true;
  } catch (err) {
    logger.warn('Не удалось удалить сообщение:', err.message);
    return false;
  }
}

function warnLogKeyboard(userId, warnMessageId) {
  return {
    inline_keyboard: [
      [
        { text: t('log.button_ban'), callback_data: `wban:${userId}:${warnMessageId}` },
        { text: t('log.button_cancel'), callback_data: `wcancel:${userId}:${warnMessageId}` },
      ],
    ],
  };
}

/**
 * Пишет запись в лог-канал (если задан LOG_CHAT_ID).
 * Для предупреждений с warnMessageId добавляет кнопки BAN / Отмена.
 */
export async function logAction(bot, { actionKey, user, userHtml, reason, text, warnMessageId, trustUserId }) {
  if (!config.logChatId) return;
  const opts = { parse_mode: 'HTML' };
  if (actionKey === 'action_warn' && warnMessageId && user?.id) {
    opts.reply_markup = warnLogKeyboard(user.id, warnMessageId);
  } else if (trustUserId) {
    // Удаление за ссылку в био: добавить автора в доверенные (/wl) или забанить.
    opts.reply_markup = {
      inline_keyboard: [
        [
          { text: t('log.button_trust'), callback_data: `wtrust:${trustUserId}` },
          { text: t('log.button_ban'), callback_data: `wban:${trustUserId}:0` },
        ],
      ],
    };
  }
  try {
    await bot.telegram.sendMessage(
      config.logChatId,
      t('log.entry', {
        action: t(`log.${actionKey}`),
        user: userHtml ?? mention(user),
        reason: reason || '—',
        text: escapeHtml((text || '').slice(0, 300)) || '—',
      }),
      opts,
    );
  } catch (err) {
    logger.warn('Не удалось записать в лог-канал:', err.message);
  }
}

/**
 * Выдаёт варн. При достижении лимита — мьютит на WARN_MUTE_HOURS часов.
 */
export async function warnUser(ctx, { reasonText }) {
  const chatId = ctx.chat.id;
  const user = ctx.msg.from;
  if (isStaticAdmin(user?.id)) return;
  const count = addWarn(chatId, user.id);
  const m = mention(user);
  const originalText = ctx.msg.text || ctx.msg.caption;

  if (count >= config.warnLimit) {
    const until = Math.floor(Date.now() / 1000) + config.warnMuteHours * 3600;
    try {
      await ctx.telegram.restrictChatMember(chatId, user.id, {
        permissions: { can_send_messages: false },
        until_date: until,
      });
      resetWarns(chatId, user.id);
      clearFlood(user.id);
      await logAction(ctx, {
        actionKey: 'action_warn',
        user,
        reason: reasonText,
        text: originalText,
      });
      await logAction(ctx, {
        actionKey: 'action_mute',
        user,
        reason: t('reason.warn_limit', { hours: config.warnMuteHours }),
        text: '',
      });
    } catch (err) {
      logger.warn('Не удалось замьютить за варны:', err.message);
    }
  } else {
    let warnMessageId;
    try {
      const sent = await ctx.reply(
        t('warn.issued', { user: m, count, limit: config.warnLimit, reason: reasonText }),
        { parse_mode: 'HTML' },
      );
      warnMessageId = sent.message_id;
      if (config.warnMessageTtlSec > 0) {
        scheduleDelete(chatId, warnMessageId, config.warnMessageTtlSec);
      }
    } catch (err) {
      logger.warn('Не удалось отправить предупреждение:', err.message);
    }
    await logAction(ctx, {
      actionKey: 'action_warn',
      user,
      reason: reasonText,
      text: originalText,
      warnMessageId,
    });
  }
}

/**
 * Перманентный бан + запись в лог.
 */
export async function banUser(ctx, { reasonText }) {
  const chatId = ctx.chat.id;
  const user = ctx.msg.from;
  if (isStaticAdmin(user?.id)) return;
  try {
    await ctx.telegram.banChatMember(chatId, user.id);
    clearFlood(user.id);
  } catch (err) {
    logger.warn('Не удалось забанить:', err.message);
  }
  await logAction(ctx, {
    actionKey: 'action_ban',
    user,
    reason: reasonText,
    text: ctx.msg.text || ctx.msg.caption,
  });
}

/**
 * Мут на N минут + запись в лог.
 */
export async function muteUser(ctx, { minutes, reasonText }) {
  const chatId = ctx.chat.id;
  const user = ctx.msg.from;
  if (isStaticAdmin(user?.id)) return;
  const until = Math.floor(Date.now() / 1000) + minutes * 60;
  try {
    await ctx.telegram.restrictChatMember(chatId, user.id, {
      permissions: { can_send_messages: false },
      until_date: until,
    });
    clearFlood(user.id);
  } catch (err) {
    logger.warn('Не удалось замьютить:', err.message);
  }
  await logAction(ctx, {
    actionKey: 'action_mute',
    user,
    reason: reasonText,
    text: ctx.msg.text || ctx.msg.caption,
  });
}
