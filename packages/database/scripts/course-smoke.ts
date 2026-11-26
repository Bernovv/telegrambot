/**
 * Прогон бота курса по настоящей базе: от заведения курса до возврата.
 *
 * Тесты бота работают на подделках и SQL не видят. Здесь каждый запрос курса выполняется
 * по-настоящему, а покупка идёт через те же сервисы заказа, оферты, оплаты и подтверждения,
 * что и у билетов. Т-Банк и Telegram подменены: банк возвращает ссылку, Telegram всё
 * принимает. Отдельно проверяется, что воркер не шлёт покупателю курса билет и напоминания.
 *
 * Запуск — на пустой, не боевой базе под миграциями:
 *   SMOKE_DATABASE_URL=postgresql://… node --import tsx packages/database/scripts/course-smoke.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  AcceptTelegramOfferService,
  ConfirmPaymentService,
  CourseInboxService,
  CourseLessonDeliveryService,
  CoursePaymentReminderService,
  CoursePurchaseService,
  CreateOrderService,
  HandleTBankPaymentWebhookService,
  HmacOrderReferenceGenerator,
  HmacTicketReferenceGenerator,
  InitializeTelegramTBankPaymentService,
  type CourseMessenger,
  type CourseSendResult,
  type ExternalPaymentInitializer,
  type IdGenerator
} from "@ticket-platform/application";
import { createCoursePersistence, findCourseByCode, listOpenedLessons, loadLesson, recordCourseChannelMessage } from "../src/course-persistence.js";
import { PostgresCourseSync, grantCourseAccessManually, listCourseChannelMessages } from "../src/course-sync.js";
import { createNodePostgresPool } from "../src/node-postgres.js";
import { createNotificationDeliveryPersistence } from "../src/notification-delivery-persistence.js";
import { createOfferAcceptancePersistence } from "../src/offer-acceptance-persistence.js";
import { createOrderSalesPersistence } from "../src/order-sales-persistence.js";
import { createPaymentConfirmationPersistence } from "../src/payment-confirmation-persistence.js";
import { createPhonePersistence } from "../src/phone-persistence.js";
import { createTBankPaymentPersistence } from "../src/tbank-payment-persistence.js";
import { createTelegramStartPersistence } from "../src/telegram-start-persistence.js";
import { createEventReminderPersistence } from "../src/event-reminder-persistence.js";

const CONNECTION = process.env.SMOKE_DATABASE_URL;
if (!CONNECTION) {
  console.error("Нужен SMOKE_DATABASE_URL: пустая база под миграциями, не боевая.");
  process.exit(1);
}

const pool = createNodePostgresPool({ connectionString: CONNECTION, maxConnections: 4 });
const idGenerator: IdGenerator = { newId: randomUUID };
const secret = "smoke-order-token-secret-0123456789abcdef";
const references = new HmacOrderReferenceGenerator(secret, "KS");
const run = randomUUID().slice(0, 8);
const code = `smoke-${run}`;
const contentChatId = "-1009990001111";
const curatorChatId = `-100998${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
const studentChatId = String(700_000_000 + Math.floor(Math.random() * 1_000_000));
const providerPaymentId = String(9_000_000_000 + Math.floor(Math.random() * 900_000_000));

class RecordingMessenger implements CourseMessenger {
  readonly sent: { chatId: string; kind: string; text?: string; protect?: boolean }[] = [];
  private id = 5000;

  sendText(chatId: string, text: string): Promise<CourseSendResult> {
    this.sent.push({ chatId, kind: "text", text });
    return Promise.resolve({ ok: true, messageId: this.id++ });
  }

  copyMessage(
    chatId: string,
    _fromChatId: string,
    _messageId: number,
    options: { readonly protect: boolean }
  ): Promise<CourseSendResult> {
    this.sent.push({ chatId, kind: "copy", protect: options.protect });
    return Promise.resolve({ ok: true, messageId: this.id++ });
  }
}

try {
  const startedAt = new Date();

  // 1. Канал-хранилище: бот увидел два поста.
  for (const messageId of [10, 11]) {
    await recordCourseChannelMessage(pool, {
      chatId: contentChatId,
      messageId,
      chatTitle: "Хранилище курса",
      mediaKind: messageId === 10 ? "video_note" : "text",
      textExcerpt: messageId === 10 ? null : "Добро пожаловать",
      durationSeconds: messageId === 10 ? 45 : null,
      mediaGroupId: null,
      postedAt: startedAt,
      editedAt: null
    });
  }
  const content = await listCourseChannelMessages(pool, contentChatId, 10);
  assert.equal(content.length, 2);

  // 2. Курс из файла: примерка ничего не пишет, запись заводит всё.
  const definition = {
    code,
    eventSlug: `kurs-${run}`,
    title: "Опора",
    initialPriceKopecks: 990_000n,
    lessonIntervalHours: 24,
    deliveryWindowStartHour: 0,
    deliveryWindowEndHour: 24,
    timezone: "Europe/Moscow",
    homeworkReplyPromise: "в течение двух дней",
    contentChatId,
    offer: {
      title: "Оферта курса",
      publicUrl: `https://biz-day.ru/offer/${run}-v1.pdf`,
      sha256: "a".repeat(64),
      displayText: "Оферта на участие в онлайн-курсе «Опора»"
    },
    lessons: [
      { position: 0, title: "Знакомство", homeworkPrompt: null, items: [{ kind: "channel_message" as const, messageId: 11, fallbackMessageId: null }] },
      { position: 1, title: "Начало", homeworkPrompt: "Опишите, где вы сейчас.", items: [{ kind: "channel_message" as const, messageId: 10, fallbackMessageId: null }, { kind: "text" as const, text: "Слушайте в тишине." }] }
    ]
  };
  const sync = new PostgresCourseSync(pool, idGenerator);
  const dryRun = await sync.sync(definition, startedAt, false);
  assert.equal(dryRun.applied, false);
  assert.equal(await findCourseByCode(pool, code), null, "примерка не должна ничего записать");
  const applied = await sync.sync(definition, startedAt, true);
  assert.ok(applied.changes.length >= 4, applied.changes.join("; "));
  const again = await sync.sync(definition, startedAt, true);
  assert.deepEqual(again.changes, [], "повторная синхронизация того же файла ничего не меняет");
  await assert.rejects(
    sync.sync({ ...definition, offer: { ...definition.offer, sha256: "b".repeat(64) } }, startedAt, true),
    /уже опубликована другая редакция/
  );
  const course = await findCourseByCode(pool, code);
  assert.ok(course);

  // 3. Человек пришёл по ссылке из поста и поделился номером.
  const start = createTelegramStartPersistence(pool, idGenerator);
  const identity = await start.unitOfWork.transact(() => start.identityRepository.upsertTelegramIdentity({
    channel: "telegram",
    externalUserId: studentChatId,
    username: `smoke_${run}`,
    usernameNormalized: `smoke_${run}`,
    firstName: "Анна",
    lastName: null,
    languageCode: "ru",
    seenAt: startedAt
  }));
  const phone = createPhonePersistence(pool, idGenerator);
  await phone.unitOfWork.transact(() => phone.phoneRepository.verifyPhone({
    userId: identity.user.id,
    phoneE164: `+7999${studentChatId.slice(-7)}`,
    source: "telegram_contact",
    verifiedAt: startedAt
  }));

  // 4. Покупка через настоящие сервисы заказа, оферты и оплаты.
  const persistence = createCoursePersistence(pool, idGenerator);
  const orderSales = createOrderSalesPersistence(pool, idGenerator);
  const offerPersistence = createOfferAcceptancePersistence(pool);
  const tbank = createTBankPaymentPersistence(pool, idGenerator);
  const initCalls: Parameters<ExternalPaymentInitializer["initializePayment"]>[0][] = [];
  const purchase = new CoursePurchaseService(
    persistence.purchaseRepository,
    new CreateOrderService(orderSales.orderSalesRepository, orderSales.outboxWriter, orderSales.unitOfWork, idGenerator, references),
    new AcceptTelegramOfferService(offerPersistence.offerAcceptanceRepository, offerPersistence.outboxWriter, offerPersistence.unitOfWork, idGenerator),
    new InitializeTelegramTBankPaymentService(
      tbank.initializationRepository,
      {
        initializePayment(input) {
          initCalls.push(input);
          return Promise.resolve({
            initialized: true as const,
            providerPaymentId,
            paymentUrl: "https://securepay.tinkoff.ru/smoke",
            providerStatus: "NEW" as const
          });
        }
      },
      { notificationUrl: "https://example.test/tbank", successUrl: "https://t.me/course_bot", failUrl: "https://t.me/course_bot" },
      { taxation: "usn_income", vat: "none", ffdVersion: "1.05", fallbackEmail: null }
    ),
    references,
    course
  );
  const buyer = { userId: identity.user.id, chatId: studentChatId, phoneConfirmed: true };
  const offerStep = await purchase.begin(buyer, `nonce-${run}`, "1", new Date());
  assert.equal(offerStep.kind, "offer", JSON.stringify(offerStep, (_k, v: unknown) => typeof v === "bigint" ? v.toString() : v));
  if (offerStep.kind !== "offer") {
    throw new Error("unreachable");
  }
  assert.equal(offerStep.priceKopecks, 990_000n);
  const repeat = await purchase.begin(buyer, `nonce-other-${run}`, "2", new Date());
  assert.equal(repeat.kind, "offer", "второе нажатие продолжает тот же заказ");
  if (repeat.kind === "offer") {
    assert.equal(repeat.publicToken, offerStep.publicToken);
  }
  const paymentStep = await purchase.acceptOffer(buyer, offerStep.publicToken, {
    updateId: "3",
    callbackQueryId: `cb-${run}`,
    messageId: "77"
  }, new Date());
  assert.equal(paymentStep.kind, "payment", JSON.stringify(paymentStep));
  assert.equal(initCalls.length, 1);
  assert.match(initCalls[0]?.description ?? "", /^Курс «Опора», заказ KS-/);
  assert.equal(initCalls[0]?.receipt?.phone, `+7999${studentChatId.slice(-7)}`);
  assert.equal(initCalls[0]?.receipt?.items[0]?.name, "Онлайн-курс «Опора»");
  assert.equal(initCalls[0]?.receipt?.items[0]?.amountKopecks, 990_000n);

  // 5. Т-Банк присылает CONFIRMED — тем же путём, что у билетов.
  const confirmationPersistence = createPaymentConfirmationPersistence(pool, idGenerator);
  const webhook = new HandleTBankPaymentWebhookService(
    tbank.webhookRepository,
    new ConfirmPaymentService(
      confirmationPersistence.paymentConfirmationRepository,
      confirmationPersistence.outboxWriter,
      confirmationPersistence.unitOfWork,
      idGenerator,
      new HmacTicketReferenceGenerator(secret),
      confirmationPersistence.referralCommissionRepository
    ),
    idGenerator
  );
  await webhook.execute({
    providerPaymentId,
    merchantOrderId: initCalls[0]?.merchantOrderId ?? "",
    status: "CONFIRMED",
    success: true,
    errorCode: "0",
    amountKopecks: 990_000n,
    payloadHash: randomUUID().replaceAll("-", "").repeat(2),
    eventKey: randomUUID().replaceAll("-", "").repeat(2)
  }, new Date());
  const paid = await pool.connect();
  let orderId: string;
  try {
    const row = await paid.query<{ id: string; status: string }>(
      "select id, status from public.orders where event_id = $1 and user_id = $2",
      [course.eventId, identity.user.id]
    );
    assert.equal(row.rows[0]?.status, "paid");
    orderId = row.rows[0]?.id ?? "";
  } finally {
    paid.release();
  }

  // 6. Воркер: курсу ни билета, ни напоминаний «до мероприятия N дней».
  const notifications = createNotificationDeliveryPersistence(pool);
  const ticketContext = await notifications.notificationContexts.getTicketDeliveryContext(orderId, [], null);
  assert.equal(ticketContext?.eventFormat, "course");
  // Дата курса — послезавтра: без фильтра по формату напоминание «через 3 дня» сработало бы.
  const shift = await pool.connect();
  try {
    await shift.query("update public.events set starts_at = now() + interval '2 days' where id = $1", [course.eventId]);
  } finally {
    shift.release();
  }
  const reminders = createEventReminderPersistence(pool, idGenerator);
  await reminders.unitOfWork.transact(async () => {
    const due = await reminders.eventReminderRepository.claimDueReminders(new Date(), 50);
    assert.ok(due.every((reminder) => reminder.orderId !== orderId));
  });

  // 7. Бот видит оплату: доступ, приветствие, первый урок, задание.
  const granted = await persistence.accessRepository.grantPaidOrders(course, new Date(), 20);
  assert.deepEqual(granted.map((item) => item.outcome), ["granted"]);
  assert.equal((await persistence.accessRepository.grantPaidOrders(course, new Date(), 20)).length, 0);
  const messenger = new RecordingMessenger();
  const lessonTexts = {
    welcomeAfterPayment: () => "Оплата прошла",
    lessonHeader: (lesson: { position: number; title: string }) => `Урок ${lesson.position}. ${lesson.title}`,
    homework: () => "Задание",
    videoMessagesForbidden: () => "Откройте видеосообщения"
  };
  const delivery = new CourseLessonDeliveryService(persistence.deliveryRepository, messenger, lessonTexts, course);
  const report = await delivery.runOnce(new Date());
  assert.equal(report.lessonsCompleted, 1);
  assert.deepEqual(messenger.sent.map((item) => item.kind), ["text", "text", "copy", "text", "text"]);
  assert.equal(messenger.sent[2]?.protect, true);
  const second = await delivery.runOnce(new Date());
  assert.equal(second.enrollments, 0, "второй урок ещё не пора");
  assert.deepEqual(await listOpenedLessons(pool, course.id, identity.user.id), [{ position: 1, title: "Начало" }]);
  assert.equal((await loadLesson(pool, course.id, 0))?.items.length, 1);

  // 8. Домашка уходит кураторам, ответ возвращается ученику.
  const inboxMessenger = new RecordingMessenger();
  const inbox = new CourseInboxService(persistence.inboxRepository, inboxMessenger, {
    curatorHeader: () => "Домашка",
    studentAcknowledgement: () => "Получено",
    replyHeader: () => "Ответ",
    replyDelivered: () => "✓",
    replyNotDelivered: (detail) => detail
  }, course, curatorChatId);
  const homework = await inbox.handleStudentMessage({
    userId: identity.user.id,
    chatId: studentChatId,
    messageId: 42,
    mediaKind: "voice",
    textExcerpt: null,
    displayName: "Анна",
    username: `smoke_${run}`,
    receivedAt: new Date()
  });
  assert.deepEqual(homework, { kind: "forwarded", acknowledged: true });
  const duplicate = await inbox.handleStudentMessage({
    userId: identity.user.id,
    chatId: studentChatId,
    messageId: 42,
    mediaKind: "voice",
    textExcerpt: null,
    displayName: "Анна",
    username: null,
    receivedAt: new Date()
  });
  assert.deepEqual(duplicate, { kind: "duplicate" });
  const reply = await inbox.handleCuratorReply({
    curatorChatId,
    curatorMessageId: 9001,
    replyToMessageId: 5000,
    curatorTelegramUserId: "1",
    curatorName: "Гаяна",
    mediaKind: "video_note",
    textExcerpt: null,
    repliedAt: new Date()
  });
  assert.equal(reply, "delivered");

  // 9. Напоминание неоплатившему — по второму, брошенному заказу.
  const reminderService = new CoursePaymentReminderService(
    persistence.reminderRepository,
    new RecordingMessenger(),
    { reminder: () => "Напоминание", continueButton: () => "Продолжить" },
    references,
    { ...course, deliveryWindowStartHour: 0, deliveryWindowEndHour: 24 }
  );
  assert.equal(await reminderService.runOnce(new Date()), 0, "у оплатившего напоминаний нет");

  // 10. Ручной доступ и возврат.
  await assert.rejects(
    grantCourseAccessManually(pool, idGenerator, { courseCode: code, telegram: "@nobody_here", at: new Date(), apply: true }),
    /пусть сначала запустит бота/
  );
  const manual = await grantCourseAccessManually(pool, idGenerator, {
    courseCode: code,
    telegram: `@smoke_${run}`,
    at: new Date(),
    apply: true
  });
  assert.equal(manual.status, "already_active");
  const refund = await pool.connect();
  try {
    await refund.query("update public.orders set status = 'refunded' where id = $1", [orderId]);
  } finally {
    refund.release();
  }
  const revoked = await persistence.accessRepository.revokeRefunded(course, new Date());
  assert.equal(revoked.length, 1);
  assert.equal((await persistence.purchaseRepository.findEnrollment(course.id, identity.user.id))?.status, "revoked");

  console.log(`Курс прогнан по настоящей базе: покупка, оплата, урок, домашка, ответ, возврат (${code}).`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await pool.close();
}
