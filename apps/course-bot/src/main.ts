import { v7 as uuidv7 } from "uuid";
import {
  AcceptTelegramOfferService,
  CourseInboxService,
  CourseLessonDeliveryService,
  CoursePaymentReminderService,
  CoursePurchaseService,
  CreateOrderService,
  HmacOrderReferenceGenerator,
  InitializeTelegramTBankPaymentService,
  type CourseMessenger,
  type CourseSettings,
  type IdGenerator
} from "@ticket-platform/application";
import { loadCourseBotConfig } from "@ticket-platform/config";
import {
  createCoursePersistence,
  createNodePostgresPool,
  createOfferAcceptancePersistence,
  createOrderSalesPersistence,
  createPhonePersistence,
  createTBankPaymentPersistence,
  createTelegramStartPersistence,
  findCourseByCode,
  listOpenedLessons,
  loadLesson,
  recordCourseChannelMessage
} from "@ticket-platform/database";
import { normalizeTelegramUsername, parseStartPayload } from "@ticket-platform/domain";
import { InvalidPhoneNumberError, LibPhoneNumberNormalizer } from "@ticket-platform/messenger-core";
import { createLogger, type Logger } from "@ticket-platform/observability";
import { TBankPaymentProvider } from "@ticket-platform/payment-tbank";
import { Bot } from "grammy";
import { registerCourseHandlers } from "./bot.js";
import { GrammyCourseMessenger } from "./telegram.js";
import {
  curatorNotices,
  inboxTexts,
  lessonTexts,
  reminderTexts,
  salesTexts
} from "./texts.js";

const REMINDER_INTERVAL_MS = 5 * 60_000;

export async function bootstrapCourseBot(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadCourseBotConfig(env);
  const logger = createLogger({ service: "course-bot", environment: config.appEnv });
  const pool = createNodePostgresPool({
    connectionString: config.databaseUrl,
    maxConnections: config.databasePoolMax,
    applicationName: "ticket-platform-course-bot",
    onIdleClientError(error) {
      logger.error("postgres idle client failed", { errorType: error.name });
    }
  });
  await pool.ping();

  const course = await findCourseByCode(pool, config.courseCode);
  if (!course) {
    await pool.close();
    throw new Error(
      `Курса ${config.courseCode} в базе нет. Заведите его: pnpm course:sync --file <курс>.json --apply`
    );
  }

  const idGenerator: IdGenerator = { newId: uuidv7 };
  const references = new HmacOrderReferenceGenerator(
    config.orderTokenSecret,
    config.orderNumberPrefix
  );
  const orderSales = createOrderSalesPersistence(pool, idGenerator);
  const orders = new CreateOrderService(
    orderSales.orderSalesRepository,
    orderSales.outboxWriter,
    orderSales.unitOfWork,
    idGenerator,
    references
  );
  const offerPersistence = createOfferAcceptancePersistence(pool);
  const offers = new AcceptTelegramOfferService(
    offerPersistence.offerAcceptanceRepository,
    offerPersistence.outboxWriter,
    offerPersistence.unitOfWork,
    idGenerator
  );
  const payments = config.tbankPayments.enabled
    ? new InitializeTelegramTBankPaymentService(
        createTBankPaymentPersistence(pool, idGenerator).initializationRepository,
        new TBankPaymentProvider({
          baseUrl: config.tbankPayments.apiBaseUrl,
          terminalKey: config.tbankPayments.terminalKey,
          password: config.tbankPayments.password,
          timeoutMs: config.tbankPayments.timeoutMs
        }),
        {
          notificationUrl: config.tbankPayments.notificationUrl,
          successUrl: config.tbankPayments.successUrl,
          failUrl: config.tbankPayments.failUrl
        },
        config.tbankPayments.receipt ?? undefined
      )
    : undefined;
  const persistence = createCoursePersistence(pool, idGenerator);
  const startPersistence = createTelegramStartPersistence(pool, idGenerator);
  const phonePersistence = createPhonePersistence(pool, idGenerator);
  const phoneNormalizer = new LibPhoneNumberNormalizer(config.telegramDefaultCountry);

  const bot = new Bot(
    config.courseBotToken,
    config.telegramApiRoot ? { client: { apiRoot: config.telegramApiRoot } } : undefined
  );
  const messenger = new GrammyCourseMessenger(bot.api);
  const purchase = new CoursePurchaseService(
    persistence.purchaseRepository,
    orders,
    offers,
    payments,
    references,
    course
  );
  const delivery = new CourseLessonDeliveryService(
    persistence.deliveryRepository,
    messenger,
    lessonTexts,
    course
  );
  const inbox = config.curatorChatId
    ? new CourseInboxService(
        persistence.inboxRepository,
        messenger,
        inboxTexts,
        course,
        config.curatorChatId
      )
    : null;
  const reminders = new CoursePaymentReminderService(
    persistence.reminderRepository,
    messenger,
    reminderTexts,
    references,
    course
  );

  registerCourseHandlers(bot, {
    course,
    curatorChatId: config.curatorChatId,
    messenger,
    purchase,
    inbox,
    logger,
    identify(user, at, startPayload) {
      return startPersistence.unitOfWork.transact(async () => {
        const identity = await startPersistence.identityRepository.upsertTelegramIdentity({
          channel: "telegram",
          externalUserId: String(user.id),
          username: user.username ?? null,
          usernameNormalized: normalizeTelegramUsername(user.username),
          firstName: user.first_name,
          lastName: user.last_name ?? null,
          languageCode: user.language_code ?? null,
          seenAt: at
        });
        const payload = parseStartPayload(sourcePayload(startPayload));
        if (payload.rawPayload) {
          // Метка поста или сторис из ссылки t.me/<бот>?start=<метка>: по ней видно, что продаёт.
          await startPersistence.identityRepository.recordTouchpoint({
            userId: identity.user.id,
            channel: "telegram",
            payload,
            occurredAt: at
          });
        }
        return {
          userId: identity.user.id,
          phoneConfirmed: identity.user.phoneStatus === "verified"
            || identity.user.phoneStatus === "imported"
        };
      });
    },
    async confirmPhone(userId, rawPhone, at) {
      let phoneE164: string;
      try {
        phoneE164 = phoneNormalizer.normalize(rawPhone);
      } catch (error) {
        if (error instanceof InvalidPhoneNumberError) {
          return "invalid";
        }
        throw error;
      }
      try {
        await phonePersistence.unitOfWork.transact(() =>
          phonePersistence.phoneRepository.verifyPhone({
            userId,
            phoneE164,
            source: "telegram_contact",
            verifiedAt: at
          }));
      } catch (error) {
        // Подтверждённый номер принадлежит одному человеку: если он уже у другого аккаунта
        // Telegram, база откажет по уникальности. Человеку надо ответить, а не молчать.
        if (isUniqueViolation(error)) {
          return "taken";
        }
        throw error;
      }
      return "confirmed";
    },
    loadSaleOffer: (at) => persistence.purchaseRepository.loadSaleOffer(course, at),
    findEnrollment: (userId) => persistence.purchaseRepository.findEnrollment(course.id, userId),
    loadLesson: (position) => loadLesson(pool, course.id, position),
    listOpenedLessons: (userId) => listOpenedLessons(pool, course.id, userId),
    recordChannelPost: (post) => recordCourseChannelMessage(pool, post)
  });

  bot.catch((error) => {
    logger.error("course bot update failed", {
      updateId: String(error.ctx.update.update_id),
      errorType: error.error instanceof Error ? error.error.name : "UnknownError",
      errorMessage: error.error instanceof Error ? error.error.message : String(error.error)
    });
  });

  const loop = startBackgroundLoop({
    course,
    curatorChatId: config.curatorChatId,
    messenger,
    logger,
    intervalMs: config.pollIntervalMs,
    access: persistence.accessRepository,
    delivery,
    reminders
  });

  const stop = () => {
    loop.stop();
    void bot.stop().catch((error: unknown) => {
      logger.error("course bot stop failed", {
        errorType: error instanceof Error ? error.name : "UnknownError"
      });
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    await bot.api.setMyCommands([
      { command: "start", description: "О курсе" },
      { command: "lessons", description: "Мои уроки" },
      { command: "help", description: "Как всё устроено" }
    ]).catch((error: unknown) => {
      logger.error("course bot commands not set", {
        errorMessage: error instanceof Error ? error.message : String(error)
      });
    });
    await bot.start({
      allowed_updates: [
        "message",
        "edited_message",
        "channel_post",
        "edited_channel_post",
        "callback_query",
        "my_chat_member"
      ],
      onStart(botInfo) {
        logger.info("course bot long polling started", {
          version: config.appVersion,
          botUsername: botInfo.username,
          course: course.code,
          tbankPaymentsEnabled: config.tbankPayments.enabled,
          receiptEnabled: config.tbankPayments.enabled && config.tbankPayments.receipt !== null,
          curatorChatConfigured: config.curatorChatId !== null
        });
      }
    });
  } finally {
    loop.stop();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await pool.close();
    logger.info("course bot stopped", { version: config.appVersion });
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { readonly code?: unknown }).code === "23505";
}

/**
 * «insta_post_1» без приставки — тоже метка источника: так короче писать ссылки в постах.
 * Ссылки старого вида (source_…, partner_…) разбираются как раньше.
 */
function sourcePayload(payload: string | null): string | null {
  const trimmed = payload?.trim() ?? "";
  if (!trimmed) {
    return null;
  }
  return /^(source|partner|event)_/.test(trimmed) || trimmed.includes("__")
    ? trimmed
    : `source_${trimmed}`;
}

function startBackgroundLoop(input: {
  readonly course: CourseSettings;
  readonly curatorChatId: string | null;
  readonly messenger: CourseMessenger;
  readonly logger: Logger;
  readonly intervalMs: number;
  readonly access: ReturnType<typeof createCoursePersistence>["accessRepository"];
  readonly delivery: CourseLessonDeliveryService;
  readonly reminders: CoursePaymentReminderService;
}): { stop(): void } {
  const { course, curatorChatId, messenger, logger } = input;
  let running = false;
  let lastRemindersAt = 0;

  async function notifyCurators(text: string): Promise<void> {
    if (!curatorChatId) {
      return;
    }
    const sent = await messenger.sendText(curatorChatId, text);
    if (!sent.ok) {
      logger.error("course curator notice not sent", { detail: sent.detail });
    }
  }

  async function tick(): Promise<void> {
    if (running) {
      return;
    }
    running = true;
    try {
      const now = new Date();
      for (const revoked of await input.access.revokeRefunded(course, now)) {
        await messenger.sendText(revoked.chatId, salesTexts.accessRevoked());
        await notifyCurators(curatorNotices.revoked(revoked.orderNumber));
        logger.info("course access revoked after refund", { orderNumber: revoked.orderNumber });
      }
      for (const granted of await input.access.grantPaidOrders(course, now, 20)) {
        logger.info("course access granted", {
          orderNumber: granted.orderNumber,
          outcome: granted.outcome
        });
        await notifyCurators(
          granted.outcome === "granted"
            ? curatorNotices.newStudent(granted.displayName, granted.username, granted.orderNumber)
            : granted.outcome === "reactivated"
              ? curatorNotices.returnedStudent(granted.displayName, granted.username, granted.orderNumber)
              : curatorNotices.doublePayment(granted.displayName, granted.username, granted.orderNumber)
        );
      }
      const report = await input.delivery.runOnce(now);
      if (report.enrollments > 0) {
        logger.info("course lessons delivered", {
          enrollments: report.enrollments,
          lessonsCompleted: report.lessonsCompleted,
          messagesSent: report.messagesSent,
          postponed: report.postponed,
          blocked: report.blocked
        });
      }
      for (const problem of report.problems) {
        logger.error("course lesson part skipped", { problem });
        await notifyCurators(curatorNotices.deliveryProblem(problem));
      }
      if (now.getTime() - lastRemindersAt >= REMINDER_INTERVAL_MS) {
        lastRemindersAt = now.getTime();
        const sent = await input.reminders.runOnce(now);
        if (sent > 0) {
          logger.info("course payment reminders sent", { sent });
        }
      }
    } catch (error) {
      logger.error("course background tick failed", {
        errorType: error instanceof Error ? error.name : "UnknownError",
        errorMessage: error instanceof Error ? error.message : String(error)
      });
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    void tick();
  }, input.intervalMs);
  void tick();
  return {
    stop() {
      clearInterval(timer);
    }
  };
}

await bootstrapCourseBot();
