import {
  COURSE_CALLBACK,
  resendCourseLesson,
  type CourseInboxService,
  type CourseLesson,
  type CourseMessenger,
  type CoursePurchaseService,
  type CoursePurchaseStep,
  type CourseSaleOffer,
  type CourseSettings,
  type CourseEnrollmentView
} from "@ticket-platform/application";
import type { Logger } from "@ticket-platform/observability";
import type { Bot, Context } from "grammy";
import type { Message, User } from "grammy/types";
import {
  contactKeyboard,
  mediaDuration,
  mediaKind,
  messageExcerpt,
  studentKeyboard
} from "./telegram.js";
import { BUTTONS, lessonTexts, salesTexts } from "./texts.js";

export interface CourseBuyerIdentity {
  readonly userId: string;
  readonly phoneConfirmed: boolean;
}

export interface CourseChannelPost {
  readonly chatId: string;
  readonly chatTitle: string | null;
  readonly messageId: number;
  readonly mediaKind: ReturnType<typeof mediaKind>;
  readonly textExcerpt: string | null;
  readonly durationSeconds: number | null;
  readonly mediaGroupId: string | null;
  readonly postedAt: Date;
  readonly editedAt: Date | null;
}

/** Всё, что обработчикам нужно снаружи. Собирается в main.ts. */
export interface CourseBotDependencies {
  readonly course: CourseSettings;
  readonly curatorChatId: string | null;
  readonly messenger: CourseMessenger;
  readonly purchase: CoursePurchaseService;
  readonly inbox: CourseInboxService | null;
  readonly logger: Logger;
  identify(user: User, at: Date, startPayload: string | null): Promise<CourseBuyerIdentity>;
  confirmPhone(userId: string, rawPhone: string, at: Date): Promise<"confirmed" | "invalid" | "taken">;
  loadSaleOffer(at: Date): Promise<CourseSaleOffer | null>;
  findEnrollment(userId: string): Promise<CourseEnrollmentView | null>;
  loadLesson(position: number): Promise<CourseLesson | null>;
  listOpenedLessons(userId: string): Promise<readonly { readonly position: number; readonly title: string }[]>;
  recordChannelPost(post: CourseChannelPost): Promise<void>;
}

const PUBLIC_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function registerCourseHandlers(bot: Bot, deps: CourseBotDependencies): void {
  const { course, messenger, logger } = deps;

  async function sendIntro(chatId: string, at: Date): Promise<void> {
    const intro = await deps.loadLesson(0);
    for (const item of intro?.items ?? []) {
      if (item.kind === "text" && item.bodyText) {
        await messenger.sendText(chatId, item.bodyText);
      } else if (item.sourceChatId && item.sourceMessageId) {
        const copy = await messenger.copyMessage(chatId, item.sourceChatId, item.sourceMessageId, {
          protect: true
        });
        if (!copy.ok && copy.failure === "video_messages_forbidden" && item.fallbackMessageId) {
          await messenger.copyMessage(chatId, item.sourceChatId, item.fallbackMessageId, {
            protect: true
          });
        }
      }
    }
    const offer = await deps.loadSaleOffer(at);
    await messenger.sendText(chatId, salesTexts.intro(course, offer?.priceKopecks ?? null), {
      buttons: [[{ text: BUTTONS.enroll, callbackData: COURSE_CALLBACK.enroll }]]
    });
  }

  async function showStep(ctx: Context, chatId: string, step: CoursePurchaseStep): Promise<void> {
    switch (step.kind) {
      case "already_enrolled":
        await ctx.reply(salesTexts.alreadyEnrolled(), { reply_markup: studentKeyboard() });
        return;
      case "sales_closed":
        await ctx.reply(salesTexts.salesClosed());
        return;
      case "phone_required":
        await ctx.reply(salesTexts.phoneRequired(), { reply_markup: contactKeyboard() });
        return;
      case "offer":
        await messenger.sendText(chatId, salesTexts.offer(step.offerUrl, step.priceKopecks), {
          buttons: [[{ text: BUTTONS.acceptOffer, callbackData: COURSE_CALLBACK.accept(step.publicToken) }]]
        });
        return;
      case "payment":
        await messenger.sendText(chatId, salesTexts.payment(step.amountKopecks), {
          buttons: [[{ text: salesTexts.payButton(step.amountKopecks), url: step.paymentUrl }]]
        });
        return;
      case "payment_pending":
        await ctx.reply(salesTexts.paymentPending());
        return;
      case "payment_unavailable":
        await ctx.reply(salesTexts.paymentUnavailable());
        return;
      case "order_expired":
        await messenger.sendText(chatId, salesTexts.orderExpired(), {
          buttons: [[{ text: BUTTONS.enroll, callbackData: COURSE_CALLBACK.enroll }]]
        });
        return;
    }
  }

  async function showLessons(ctx: Context, userId: string): Promise<void> {
    const lessons = await deps.listOpenedLessons(userId);
    if (lessons.length === 0) {
      await ctx.reply(salesTexts.noLessonsYet());
      return;
    }
    await messenger.sendText(String(ctx.chat?.id ?? ""), salesTexts.lessonsList(), {
      buttons: lessons.map((lesson) => [{
        text: `${lesson.position}. ${lesson.title}`.slice(0, 64),
        callbackData: COURSE_CALLBACK.lesson(lesson.position)
      }])
    });
  }

  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) {
      return;
    }
    const at = new Date();
    const chatId = String(ctx.chat.id);
    const buyer = await deps.identify(ctx.from, at, ctx.match || null);
    const enrollment = await deps.findEnrollment(buyer.userId);
    if (enrollment?.status === "active") {
      await ctx.reply(salesTexts.welcomeBack(), { reply_markup: studentKeyboard() });
      return;
    }
    await sendIntro(chatId, at);
  });

  bot.command(["lessons", "uroki"], async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) {
      return;
    }
    const buyer = await deps.identify(ctx.from, new Date(), null);
    await showLessons(ctx, buyer.userId);
  });

  bot.command("help", async (ctx) => {
    if (ctx.chat.type !== "private") {
      return;
    }
    await ctx.reply(salesTexts.help(course));
  });

  // Узнать номер группы или канала при настройке: в .env нужен числовой chat_id.
  bot.command("chatid", async (ctx) => {
    if (ctx.chat.type === "private") {
      return;
    }
    await ctx.reply(`chat_id этого чата: ${ctx.chat.id}`);
  });

  bot.on("message:contact", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) {
      return;
    }
    const at = new Date();
    const contact = ctx.message.contact;
    if (contact.user_id !== ctx.from.id) {
      await ctx.reply(salesTexts.phoneNotYours(), { reply_markup: contactKeyboard() });
      return;
    }
    const buyer = await deps.identify(ctx.from, at, null);
    const confirmed = await deps.confirmPhone(buyer.userId, contact.phone_number, at);
    if (confirmed === "invalid") {
      await ctx.reply(salesTexts.phoneInvalid(), { reply_markup: contactKeyboard() });
      return;
    }
    if (confirmed === "taken") {
      await ctx.reply(salesTexts.phoneTaken(), { reply_markup: { remove_keyboard: true } });
      return;
    }
    await ctx.reply(salesTexts.phoneThanks(), { reply_markup: { remove_keyboard: true } });
    const chatId = String(ctx.chat.id);
    const step = await deps.purchase.begin(
      { userId: buyer.userId, chatId, phoneConfirmed: true },
      `contact-${ctx.update.update_id}`,
      String(ctx.update.update_id),
      at
    );
    await showStep(ctx, chatId, step);
  });

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    await ctx.answerCallbackQuery().catch(() => undefined);
    if (!ctx.chat || ctx.chat.type !== "private") {
      return;
    }
    const at = new Date();
    const chatId = String(ctx.chat.id);
    const buyer = await deps.identify(ctx.from, at, null);
    const person = { userId: buyer.userId, chatId, phoneConfirmed: buyer.phoneConfirmed };
    const updateId = String(ctx.update.update_id);

    if (data === COURSE_CALLBACK.enroll) {
      await showStep(ctx, chatId, await deps.purchase.begin(person, ctx.callbackQuery.id, updateId, at));
      return;
    }
    if (data === COURSE_CALLBACK.about) {
      await sendIntro(chatId, at);
      return;
    }
    if (data === COURSE_CALLBACK.lessons) {
      await showLessons(ctx, buyer.userId);
      return;
    }
    if (data.startsWith("c:accept:")) {
      const token = data.slice("c:accept:".length);
      if (!PUBLIC_TOKEN.test(token)) {
        return;
      }
      const step = await deps.purchase.acceptOffer(person, token, {
        updateId,
        callbackQueryId: ctx.callbackQuery.id,
        messageId: ctx.callbackQuery.message ? String(ctx.callbackQuery.message.message_id) : null
      }, at);
      await showStep(ctx, chatId, step);
      return;
    }
    if (data.startsWith("c:pay:")) {
      const token = data.slice("c:pay:".length);
      if (!PUBLIC_TOKEN.test(token)) {
        return;
      }
      await showStep(ctx, chatId, await deps.purchase.pay(person, token, updateId, at));
      return;
    }
    if (data.startsWith("c:lesson:")) {
      const position = Number(data.slice("c:lesson:".length));
      const enrollment = await deps.findEnrollment(buyer.userId);
      if (
        !Number.isSafeInteger(position)
        || position < 1
        || enrollment?.status !== "active"
        || position >= enrollment.nextLessonPosition
      ) {
        await ctx.reply(salesTexts.lessonNotOpened());
        return;
      }
      const lesson = await deps.loadLesson(position);
      if (!lesson) {
        await ctx.reply(salesTexts.lessonNotOpened());
        return;
      }
      await resendCourseLesson(messenger, lessonTexts, course, chatId, lesson);
    }
  });

  bot.on("channel_post", async (ctx) => {
    await deps.recordChannelPost(channelPost(ctx.channelPost, null));
  });

  bot.on("edited_channel_post", async (ctx) => {
    const post = ctx.editedChannelPost;
    await deps.recordChannelPost(
      channelPost(post, post.edit_date ? new Date(post.edit_date * 1_000) : new Date())
    );
  });

  bot.on("my_chat_member", (ctx) => {
    const chat = ctx.myChatMember.chat;
    logger.info("course bot membership changed", {
      chatId: String(chat.id),
      chatType: chat.type,
      status: ctx.myChatMember.new_chat_member.status
    });
  });

  bot.on("message", async (ctx) => {
    const message = ctx.message;
    if (ctx.chat.type === "private") {
      await handlePrivateMessage(ctx, message);
      return;
    }
    if (
      deps.inbox
      && deps.curatorChatId
      && String(ctx.chat.id) === deps.curatorChatId
      && message.reply_to_message?.from?.id === ctx.me.id
      && !message.text?.startsWith("/")
    ) {
      const outcome = await deps.inbox.handleCuratorReply({
        curatorChatId: String(ctx.chat.id),
        curatorMessageId: message.message_id,
        replyToMessageId: message.reply_to_message.message_id,
        curatorTelegramUserId: message.from ? String(message.from.id) : null,
        curatorName: message.from
          ? [message.from.first_name, message.from.last_name].filter(Boolean).join(" ")
          : null,
        mediaKind: mediaKind(message),
        textExcerpt: messageExcerpt(message),
        repliedAt: new Date(message.date * 1_000)
      });
      if (outcome === "failed") {
        logger.error("course curator reply not delivered", {
          curatorMessageId: message.message_id
        });
      }
    }
  });

  async function handlePrivateMessage(ctx: Context, message: Message): Promise<void> {
    if (!ctx.from) {
      return;
    }
    const at = new Date(message.date * 1_000);
    const buyer = await deps.identify(ctx.from, new Date(), null);
    if (message.text === BUTTONS.myLessons) {
      await showLessons(ctx, buyer.userId);
      return;
    }
    if (message.text === BUTTONS.help) {
      await ctx.reply(salesTexts.help(course));
      return;
    }
    if (message.text?.startsWith("/")) {
      await ctx.reply(salesTexts.help(course));
      return;
    }
    if (!deps.inbox) {
      logger.info("course message kept without curator chat", { messageId: message.message_id });
      await ctx.reply(salesTexts.messagesOff());
      return;
    }
    const outcome = await deps.inbox.handleStudentMessage({
      userId: buyer.userId,
      chatId: String(message.chat.id),
      messageId: message.message_id,
      mediaKind: mediaKind(message),
      textExcerpt: messageExcerpt(message),
      displayName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" "),
      username: ctx.from.username ?? null,
      receivedAt: at
    });
    if (outcome.kind === "forward_failed") {
      logger.error("course message not forwarded to curators", {
        messageId: message.message_id,
        detail: outcome.detail
      });
    }
  }
}

function channelPost(post: Message, editedAt: Date | null): CourseChannelPost {
  return {
    chatId: String(post.chat.id),
    chatTitle: "title" in post.chat ? post.chat.title ?? null : null,
    messageId: post.message_id,
    mediaKind: mediaKind(post),
    textExcerpt: messageExcerpt(post),
    durationSeconds: mediaDuration(post),
    mediaGroupId: post.media_group_id ?? null,
    postedAt: new Date(post.date * 1_000),
    editedAt
  };
}
