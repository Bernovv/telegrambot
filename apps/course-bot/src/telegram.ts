import type {
  CourseButton,
  CourseMediaKind,
  CourseMessenger,
  CourseSendFailure,
  CourseSendResult
} from "@ticket-platform/application";
import { GrammyError, HttpError, InlineKeyboard, Keyboard, type Api } from "grammy";
import { BUTTONS } from "./texts.js";
import type { Message } from "grammy/types";

/**
 * Отправка уроков и ответов через Bot API. Ошибки Telegram сводятся к нескольким понятным
 * исходам: от этого зависит, повторять ли отправку, слать ли запасное видео или оставить
 * человека в покое.
 */
export class GrammyCourseMessenger implements CourseMessenger {
  constructor(private readonly api: Api) {}

  async sendText(
    chatId: string,
    text: string,
    options: {
      readonly buttons?: readonly (readonly CourseButton[])[];
      readonly replyToMessageId?: number;
      readonly studentKeyboard?: boolean;
    } = {}
  ): Promise<CourseSendResult> {
    try {
      const message = await this.api.sendMessage(chatId, text, {
        link_preview_options: { is_disabled: true },
        ...(options.buttons ? { reply_markup: inlineKeyboard(options.buttons) } : {}),
        ...(options.studentKeyboard && !options.buttons ? { reply_markup: studentKeyboard() } : {}),
        ...(options.replyToMessageId
          ? {
              reply_parameters: {
                message_id: options.replyToMessageId,
                allow_sending_without_reply: true
              }
            }
          : {})
      });
      return { ok: true, messageId: message.message_id };
    } catch (error) {
      return classifySendError(error);
    }
  }

  async copyMessage(
    chatId: string,
    fromChatId: string,
    messageId: number,
    options: { readonly protect: boolean; readonly replyToMessageId?: number }
  ): Promise<CourseSendResult> {
    try {
      const copy = await this.api.copyMessage(chatId, fromChatId, messageId, {
        protect_content: options.protect,
        ...(options.replyToMessageId
          ? {
              reply_parameters: {
                message_id: options.replyToMessageId,
                allow_sending_without_reply: true
              }
            }
          : {})
      });
      return { ok: true, messageId: copy.message_id };
    } catch (error) {
      return classifySendError(error);
    }
  }
}

/** Постоянная клавиатура ученика под полем ввода. */
export function studentKeyboard(): Keyboard {
  return new Keyboard().text(BUTTONS.myLessons).text(BUTTONS.help).resized().persistent();
}

export function contactKeyboard(): Keyboard {
  return new Keyboard().requestContact(BUTTONS.sharePhone).resized().oneTime();
}

export function inlineKeyboard(rows: readonly (readonly CourseButton[])[]): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  rows.forEach((row, index) => {
    for (const button of row) {
      if (button.url) {
        keyboard.url(button.text, button.url);
      } else if (button.callbackData) {
        keyboard.text(button.text, button.callbackData);
      }
    }
    if (index < rows.length - 1) {
      keyboard.row();
    }
  });
  return keyboard;
}

export function classifySendError(error: unknown): Extract<CourseSendResult, { ok: false }> {
  if (error instanceof GrammyError) {
    const description = error.description;
    const detail = `${error.error_code}: ${description}`.slice(0, 500);
    return {
      ok: false,
      failure: classifyDescription(error.error_code, description),
      retryAfterSeconds: typeof error.parameters.retry_after === "number"
        ? Math.min(Math.max(error.parameters.retry_after, 1), 3_600)
        : null,
      detail
    };
  }
  if (error instanceof HttpError) {
    return {
      ok: false,
      failure: "transient",
      retryAfterSeconds: null,
      detail: `network: ${error.message}`.slice(0, 500)
    };
  }
  return {
    ok: false,
    failure: "transient",
    retryAfterSeconds: null,
    detail: (error instanceof Error ? error.message : String(error)).slice(0, 500)
  };
}

export function classifyDescription(code: number, description: string): CourseSendFailure {
  const text = description.toLowerCase();
  if (code === 429) {
    return "rate_limited";
  }
  if (code >= 500) {
    return "transient";
  }
  if (text.includes("voice_messages_forbidden") || text.includes("video messages")) {
    return "video_messages_forbidden";
  }
  if (
    code === 403
    || text.includes("chat not found")
    || text.includes("user is deactivated")
    || text.includes("bot was blocked")
  ) {
    return "blocked";
  }
  if (
    text.includes("message to copy not found")
    || text.includes("message_id_invalid")
    || text.includes("message not found")
  ) {
    return "source_missing";
  }
  return "rejected";
}

export function mediaKind(message: Message): CourseMediaKind {
  if (message.video_note) {
    return "video_note";
  }
  if (message.video) {
    return "video";
  }
  if (message.photo) {
    return "photo";
  }
  if (message.voice) {
    return "voice";
  }
  if (message.audio) {
    return "audio";
  }
  if (message.animation) {
    return "animation";
  }
  if (message.document) {
    return "document";
  }
  if (message.text) {
    return "text";
  }
  return "other";
}

export function mediaDuration(message: Message): number | null {
  return message.video_note?.duration
    ?? message.video?.duration
    ?? message.voice?.duration
    ?? message.audio?.duration
    ?? message.animation?.duration
    ?? null;
}

export function messageExcerpt(message: Message): string | null {
  return message.text ?? message.caption ?? null;
}
