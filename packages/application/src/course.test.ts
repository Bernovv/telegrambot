import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampToDeliveryWindow,
  COURSE_CALLBACK,
  CourseInboxService,
  CourseLessonDeliveryService,
  CoursePaymentReminderService,
  CoursePurchaseService,
  lessonDueAt,
  nextDeliveryWindowStart,
  type CourseButton,
  type CourseDeliveryRepository,
  type CourseInboxRepository,
  type CourseLesson,
  type CourseLessonTexts,
  type CourseMessenger,
  type CoursePurchaseRepository,
  type CourseSendResult,
  type CourseSettings,
  type DueCourseEnrollment,
  type RecordCourseDeliveryInput,
  type StudentMessageContext
} from "./course.js";

// Москва — UTC+3 без перехода на летнее время: 10:00 МСК = 07:00 UTC.
const course: CourseSettings = {
  id: "course-1",
  code: "opora",
  title: "Опора",
  eventId: "event-1",
  lessonIntervalHours: 24,
  deliveryWindowStartHour: 10,
  deliveryWindowEndHour: 21,
  timezone: "Europe/Moscow",
  homeworkReplyPromise: "в течение двух дней"
};

describe("расписание уроков", () => {
  it("первый урок — сразу после оплаты, даже ночью", () => {
    const paidAt = new Date("2026-11-26T20:30:00.000Z"); // 23:30 МСК
    assert.deepEqual(lessonDueAt(course, paidAt, 1), paidAt);
  });

  it("следующий — через сутки, а поздний вечер сдвигается в тот же день к концу окна", () => {
    const paidAt = new Date("2026-11-26T20:30:00.000Z"); // 23:30 МСК
    // Через сутки было бы 23:30 — поздно; урок уходит в 20:00 того же дня.
    assert.equal(lessonDueAt(course, paidAt, 2).toISOString(), "2026-11-27T17:00:00.000Z");
    assert.equal(lessonDueAt(course, paidAt, 3).toISOString(), "2026-11-28T17:00:00.000Z");
  });

  it("раннее утро ждёт начала окна, дневное время не трогается", () => {
    assert.equal(
      clampToDeliveryWindow(new Date("2026-11-27T03:15:40.000Z"), course).toISOString(), // 06:15
      "2026-11-27T07:00:00.000Z"
    );
    const noon = new Date("2026-11-27T09:00:00.000Z");
    assert.deepEqual(clampToDeliveryWindow(noon, course), noon);
  });

  it("ночью ближайшее окно — утро следующего дня", () => {
    assert.equal(
      nextDeliveryWindowStart(new Date("2026-11-26T19:30:00.000Z"), course).toISOString(), // 22:30
      "2026-11-27T07:00:00.000Z"
    );
  });
});

describe("CourseLessonDeliveryService", () => {
  it("после оплаты шлёт приветствие, урок копиями с запретом пересылки и задание", async () => {
    const fixture = deliveryFixture();
    const now = new Date("2026-11-26T09:00:00.000Z");

    const report = await fixture.service.runOnce(now);

    assert.equal(report.lessonsCompleted, 1);
    assert.deepEqual(fixture.messenger.calls.map((call) => call.kind), [
      "text", "text", "copy", "text"
    ]);
    assert.match(fixture.messenger.calls[0]?.text ?? "", /Оплата прошла/);
    assert.equal(fixture.messenger.calls[0]?.studentKeyboard, true);
    assert.equal(fixture.messenger.calls[1]?.text, "Урок 1. Начало");
    assert.equal(fixture.messenger.calls[2]?.protect, true);
    assert.match(fixture.messenger.calls[3]?.text ?? "", /Задание к уроку 1/);
    assert.deepEqual(fixture.repository.advances, [{
      enrollmentId: "enrollment-1",
      nextPosition: 2,
      nextDueAt: lessonDueAt(course, fixture.enrollment.grantedAt, 2),
      completedAt: null,
      at: now
    }]);
  });

  it("после перезапуска не повторяет то, что уже ушло", async () => {
    const fixture = deliveryFixture();
    fixture.repository.delivered.add("welcome");
    fixture.repository.delivered.add(`lesson:${lessonOne.id}:header`);

    await fixture.service.runOnce(new Date("2026-11-26T09:00:00.000Z"));

    assert.deepEqual(fixture.messenger.calls.map((call) => call.kind), ["copy", "text"]);
  });

  it("заблокировавшему бота больше не пишет", async () => {
    const fixture = deliveryFixture({ failFirst: "blocked" });

    const report = await fixture.service.runOnce(new Date("2026-11-26T09:00:00.000Z"));

    assert.equal(report.blocked, 1);
    assert.deepEqual(fixture.repository.blocked, ["enrollment-1"]);
    assert.equal(fixture.repository.advances.length, 0);
  });

  it("при сбое сети откладывает урок и не двигает расписание", async () => {
    const fixture = deliveryFixture({ failFirst: "transient" });
    const now = new Date("2026-11-26T09:00:00.000Z");

    const report = await fixture.service.runOnce(now);

    assert.equal(report.postponed, 1);
    assert.equal(fixture.repository.postponed[0]?.countAttempt, true);
    assert.equal(fixture.repository.postponed[0]?.retryAt.getTime(), now.getTime() + 30_000);
    assert.equal(fixture.repository.advances.length, 0);
  });

  it("закрытые видеосообщения — шлёт то же видео обычным роликом", async () => {
    const fixture = deliveryFixture({ failCopy: "video_messages_forbidden" });

    await fixture.service.runOnce(new Date("2026-11-26T09:00:00.000Z"));

    // Кружок 11 не прошёл, вместо него ушёл обычный ролик 12.
    const copies = fixture.messenger.calls.filter((call) => call.kind === "copy");
    assert.deepEqual(copies.map((call) => call.messageId), [12]);
    assert.equal(
      fixture.repository.records.find((record) => record.itemId === "item-1")?.outcome,
      "fallback"
    );
  });

  it("второй урок ночью ждёт утра, ничего не отправляя", async () => {
    const fixture = deliveryFixture({ position: 2 });
    const night = new Date("2026-11-26T20:00:00.000Z"); // 23:00 МСК

    await fixture.service.runOnce(night);

    assert.equal(fixture.messenger.calls.length, 0);
    assert.equal(fixture.repository.postponed[0]?.retryAt.toISOString(), "2026-11-27T07:00:00.000Z");
    assert.equal(fixture.repository.postponed[0]?.countAttempt, false);
  });

  it("последний урок закрывает курс", async () => {
    const fixture = deliveryFixture({ moreLessons: false });
    const now = new Date("2026-11-26T09:00:00.000Z");

    await fixture.service.runOnce(now);

    assert.equal(fixture.repository.advances[0]?.nextDueAt, null);
    assert.equal(fixture.repository.advances[0]?.completedAt, now);
  });
});

describe("CourseInboxService", () => {
  it("домашку копирует кураторам под подписью и отвечает ученику один раз за десять минут", async () => {
    const fixture = inboxFixture();
    const at = new Date("2026-11-27T09:00:00.000Z");

    const first = await fixture.service.handleStudentMessage(incoming(1, at));
    fixture.repository.previousMessageAt = at;
    const second = await fixture.service.handleStudentMessage(
      incoming(2, new Date(at.getTime() + 60_000))
    );

    assert.deepEqual(first, { kind: "forwarded", acknowledged: true });
    assert.deepEqual(second, { kind: "forwarded", acknowledged: false });
    assert.equal(fixture.repository.stored[0]?.kind, "homework");
    assert.match(fixture.messenger.calls[0]?.text ?? "", /Домашка к уроку 3/);
    assert.equal(fixture.messenger.calls[1]?.chatId, "-100500");
    assert.equal(fixture.messenger.calls[1]?.replyTo, 1000);
    assert.equal(fixture.messenger.calls[1]?.protect, false);
    assert.match(fixture.messenger.calls[2]?.text ?? "", /в течение двух дней/);
  });

  it("реплай куратора доходит ученику копией и подтверждается в группе", async () => {
    const fixture = inboxFixture();

    const outcome = await fixture.service.handleCuratorReply({
      curatorChatId: "-100500",
      curatorMessageId: 2001,
      replyToMessageId: 1000,
      curatorTelegramUserId: "42",
      curatorName: "Гаяна",
      mediaKind: "video_note",
      textExcerpt: null,
      repliedAt: new Date("2026-11-27T10:00:00.000Z")
    });

    assert.equal(outcome, "delivered");
    assert.equal(fixture.messenger.calls[0]?.chatId, "777");
    assert.match(fixture.messenger.calls[0]?.text ?? "", /задание к уроку 3/);
    assert.deepEqual(
      { chatId: fixture.messenger.calls[1]?.chatId, from: fixture.messenger.calls[1]?.fromChatId },
      { chatId: "777", from: "-100500" }
    );
    assert.equal(fixture.messenger.calls[2]?.replyTo, 2001);
  });

  it("второй раз тот же реплай не отправляет и чужой чат не слушает", async () => {
    const fixture = inboxFixture();
    fixture.repository.replyIds = [];
    const input = {
      curatorChatId: "-100500",
      curatorMessageId: 2001,
      replyToMessageId: 1000,
      curatorTelegramUserId: null,
      curatorName: null,
      mediaKind: "text" as const,
      textExcerpt: "Отлично",
      repliedAt: new Date()
    };

    assert.equal(await fixture.service.handleCuratorReply(input), "duplicate");
    assert.equal(
      await fixture.service.handleCuratorReply({ ...input, curatorChatId: "-100999" }),
      "not_found"
    );
    assert.equal(fixture.messenger.calls.length, 0);
  });
});

describe("CoursePurchaseService", () => {
  it("открывшему доступ ничего не продаёт", async () => {
    const fixture = purchaseFixture({ enrolled: true });
    assert.deepEqual(
      await fixture.service.begin(buyer, "nonce-1", "1", new Date()),
      { kind: "already_enrolled" }
    );
  });

  it("без цены или оферты продажи закрыты, телефон спрашивает только при открытых", async () => {
    assert.deepEqual(
      await purchaseFixture({ offerUrl: null }).service.begin(buyer, "n", "1", new Date()),
      { kind: "sales_closed" }
    );
    assert.deepEqual(
      await purchaseFixture().service.begin({ ...buyer, phoneConfirmed: false }, "n", "1", new Date()),
      { kind: "phone_required" }
    );
  });

  it("создаёт заказ один раз на нажатие и показывает оферту", async () => {
    const fixture = purchaseFixture();

    const step = await fixture.service.begin(buyer, "callback-9", "1", new Date());

    assert.deepEqual(step, {
      kind: "offer",
      publicToken: "t".repeat(43),
      offerUrl: "https://biz-day.ru/offer/opora-v1.pdf",
      priceKopecks: 990_000n
    });
    assert.equal(fixture.orders[0]?.idempotencyKey, "course:course-1:user-1:callback-9");
    assert.equal(fixture.orders[0]?.source, "course_bot");
  });

  it("незакрытый заказ продолжает, а не заводит новый", async () => {
    const fixture = purchaseFixture({ openOrder: "awaiting_payment" });

    const step = await fixture.service.begin(buyer, "n", "1", new Date());

    assert.equal(step.kind, "payment");
    assert.equal(fixture.orders.length, 0);
    assert.equal(fixture.payments[0]?.publicOrderToken, "token-for-order-7");
  });

  it("принятая раньше оферта ведёт сразу к оплате", async () => {
    const fixture = purchaseFixture({ offerResult: "order_not_acceptable" });

    const step = await fixture.service.acceptOffer(
      buyer,
      "t".repeat(43),
      { updateId: "5", callbackQueryId: "cb", messageId: "10" },
      new Date()
    );

    assert.deepEqual(step, {
      kind: "payment",
      paymentUrl: "https://securepay.tinkoff.ru/pay",
      amountKopecks: "990000",
      orderNumber: "KS-1"
    });
  });
});

describe("CoursePaymentReminderService", () => {
  it("ночью не напоминает, днём ведёт кнопкой туда, где человек остановился", async () => {
    const sentButtons: (readonly (readonly CourseButton[])[] | undefined)[] = [];
    const recorded: string[] = [];
    const messenger = new RecordingMessenger();
    const original = messenger.sendText.bind(messenger);
    messenger.sendText = async (chatId, text, options) => {
      sentButtons.push(options?.buttons);
      return original(chatId, text, options);
    };
    const service = new CoursePaymentReminderService(
      {
        async claimDue() {
          return [{ orderId: "order-1", chatId: "777", status: "awaiting_offer", reminder: "first" }];
        },
        async record(orderId, reminder, outcome) {
          recorded.push(`${orderId}:${reminder}:${outcome}`);
        }
      },
      messenger,
      { reminder: () => "Вы начали записываться", continueButton: () => "Продолжить" },
      { publicToken: () => ({ token: "t".repeat(43), sha256: "s".repeat(64) }) },
      course
    );

    assert.equal(await service.runOnce(new Date("2026-11-26T20:00:00.000Z")), 0);
    assert.equal(await service.runOnce(new Date("2026-11-26T09:00:00.000Z")), 1);
    assert.equal(sentButtons[0]?.[0]?.[0]?.callbackData, COURSE_CALLBACK.accept("t".repeat(43)));
    assert.deepEqual(recorded, ["order-1:first:sent"]);
  });
});

// ---------------------------------------------------------------------------------------

interface SentCall {
  readonly kind: "text" | "copy";
  readonly chatId: string;
  readonly text?: string;
  readonly fromChatId?: string;
  readonly messageId?: number;
  readonly protect?: boolean;
  readonly replyTo?: number;
  readonly studentKeyboard?: boolean;
}

type Failure = Extract<CourseSendResult, { ok: false }>["failure"];

class RecordingMessenger implements CourseMessenger {
  readonly calls: SentCall[] = [];
  private nextId = 1000;

  constructor(
    private failFirst: Failure | null = null,
    private failCopy: Failure | null = null
  ) {}

  async sendText(
    chatId: string,
    text: string,
    options?: { readonly replyToMessageId?: number; readonly studentKeyboard?: boolean; readonly buttons?: readonly (readonly CourseButton[])[] }
  ): Promise<CourseSendResult> {
    const failure = this.takeFailure();
    if (failure) {
      return failure;
    }
    this.calls.push({
      kind: "text",
      chatId,
      text,
      ...(options?.replyToMessageId ? { replyTo: options.replyToMessageId } : {}),
      ...(options?.studentKeyboard ? { studentKeyboard: true } : {})
    });
    return { ok: true, messageId: this.nextId++ };
  }

  async copyMessage(
    chatId: string,
    fromChatId: string,
    messageId: number,
    options: { readonly protect: boolean; readonly replyToMessageId?: number }
  ): Promise<CourseSendResult> {
    const failure = this.takeFailure();
    if (failure) {
      return failure;
    }
    if (this.failCopy) {
      const copyFailure = this.failCopy;
      this.failCopy = null;
      return { ok: false, failure: copyFailure, retryAfterSeconds: null, detail: copyFailure };
    }
    this.calls.push({
      kind: "copy",
      chatId,
      fromChatId,
      messageId,
      protect: options.protect,
      ...(options.replyToMessageId ? { replyTo: options.replyToMessageId } : {})
    });
    return { ok: true, messageId: this.nextId++ };
  }

  private takeFailure(): Extract<CourseSendResult, { ok: false }> | null {
    if (!this.failFirst) {
      return null;
    }
    const failure = this.failFirst;
    this.failFirst = null;
    return { ok: false, failure, retryAfterSeconds: null, detail: failure };
  }
}

const lessonOne: CourseLesson = {
  id: "lesson-1",
  position: 1,
  title: "Начало",
  homeworkPrompt: "Опишите, где вы сейчас.",
  items: [{
    id: "item-1",
    kind: "channel_message",
    bodyText: null,
    sourceChatId: "-100123",
    sourceMessageId: 11,
    fallbackMessageId: 12
  }]
};

const texts: CourseLessonTexts = {
  welcomeAfterPayment: () => "Оплата прошла ✅",
  lessonHeader: (lesson) => `Урок ${lesson.position}. ${lesson.title}`,
  homework: (lesson) => `Задание к уроку ${lesson.position}`,
  videoMessagesForbidden: () => "Откройте видеосообщения"
};

function deliveryFixture(options: {
  readonly failFirst?: Failure;
  readonly failCopy?: Failure;
  readonly position?: number;
  readonly moreLessons?: boolean;
} = {}) {
  const enrollment: DueCourseEnrollment = {
    enrollmentId: "enrollment-1",
    chatId: "777",
    position: options.position ?? 1,
    grantedAt: new Date("2026-11-26T08:30:00.000Z"),
    grantedSource: "payment",
    deliveryAttempts: 0
  };
  const state = {
    delivered: new Set<string>(),
    records: [] as RecordCourseDeliveryInput[],
    advances: [] as Parameters<CourseDeliveryRepository["advance"]>[0][],
    postponed: [] as Parameters<CourseDeliveryRepository["postpone"]>[0][],
    blocked: [] as string[]
  };
  const fake: CourseDeliveryRepository = {
    async claimDue() {
      return [enrollment];
    },
    async loadLesson(_courseId, position) {
      return { ...lessonOne, position, id: `lesson-${position}` };
    },
    async hasLessonFrom() {
      return options.moreLessons ?? true;
    },
    async deliveredKeys() {
      return state.delivered;
    },
    async recordDelivery(input) {
      state.records.push(input);
    },
    async advance(input) {
      state.advances.push(input);
    },
    async postpone(input) {
      state.postponed.push(input);
    },
    async markBlocked(enrollmentId) {
      state.blocked.push(enrollmentId);
    }
  };
  const messenger = new RecordingMessenger(options.failFirst ?? null, options.failCopy ?? null);
  return {
    enrollment,
    repository: state,
    messenger,
    service: new CourseLessonDeliveryService(fake, messenger, texts, course)
  };
}

function inboxFixture() {
  const state = {
    previousMessageAt: null as Date | null,
    stored: [] as { kind: "homework" | "question" }[],
    replyIds: ["reply-1"] as string[]
  };
  const fake: CourseInboxRepository = {
    async studentContext(): Promise<StudentMessageContext> {
      return {
        enrollmentId: "enrollment-1",
        enrollmentActive: true,
        lastLesson: { id: "lesson-3", position: 3, title: "Опора", hasHomework: true },
        previousMessageAt: state.previousMessageAt
      };
    },
    async recordStudentMessage(input) {
      state.stored.push({ kind: input.kind });
      return { id: `message-${state.stored.length}`, kind: input.kind };
    },
    async markForwarded() {},
    async findByCuratorMessage(_chatId, messageId) {
      return messageId === 1000
        ? { studentMessageId: "message-1", studentChatId: "777", kind: "homework" as const, lessonPosition: 3 }
        : null;
    },
    async recordCuratorReply() {
      return state.replyIds.shift() ?? null;
    },
    async markReplyDelivered() {}
  };
  const messenger = new RecordingMessenger();
  return {
    repository: state,
    messenger,
    service: new CourseInboxService(
      fake,
      messenger,
      {
        curatorHeader: (input) => input.kind === "homework" && input.lesson
          ? `Домашка к уроку ${input.lesson.position}`
          : "Вопрос",
        studentAcknowledgement: (_kind, settings) => `Гаяна ответит ${settings.homeworkReplyPromise ?? ""}`,
        replyHeader: (_kind, position) => `Ответ на ваше задание к уроку ${position ?? ""}`,
        replyDelivered: () => "✓",
        replyNotDelivered: (detail) => detail
      },
      course,
      "-100500"
    )
  };
}

function incoming(messageId: number, receivedAt: Date) {
  return {
    userId: "user-1",
    chatId: "777",
    messageId,
    mediaKind: "voice" as const,
    textExcerpt: null,
    displayName: "Анна",
    username: "anna",
    receivedAt
  };
}

const buyer = { userId: "user-1", chatId: "777", phoneConfirmed: true };

function purchaseFixture(options: {
  readonly enrolled?: boolean;
  readonly offerUrl?: string | null;
  readonly openOrder?: "awaiting_offer" | "awaiting_payment";
  readonly offerResult?: "order_not_acceptable";
} = {}) {
  const orders: Parameters<ConstructorParameters<typeof CoursePurchaseService>[1]["execute"]>[0][] = [];
  const payments: Parameters<NonNullable<ConstructorParameters<typeof CoursePurchaseService>[3]>["execute"]>[0][] = [];
  const repository: CoursePurchaseRepository = {
    async loadSaleOffer() {
      return {
        productId: "product-1",
        currency: "RUB",
        priceKopecks: 990_000n,
        offerUrl: options.offerUrl === undefined ? "https://biz-day.ru/offer/opora-v1.pdf" : options.offerUrl,
        salesOpen: true
      };
    },
    async findEnrollment() {
      return options.enrolled
        ? { id: "enrollment-1", status: "active", nextLessonPosition: 2, grantedAt: new Date() }
        : null;
    },
    async findOpenOrder() {
      return options.openOrder ? { orderId: "order-7", status: options.openOrder } : null;
    }
  };
  const service = new CoursePurchaseService(
    repository,
    {
      async execute(command) {
        orders.push(command);
        return {
          orderId: "order-1",
          orderNumber: "KS-1",
          publicToken: "t".repeat(43),
          offerPublicUrl: "https://biz-day.ru/offer/opora-v1.pdf",
          status: "awaiting_offer",
          currency: "RUB",
          totalKopecks: "990000",
          walletAppliedKopecks: "0",
          externalDueKopecks: "990000",
          expiresAt: new Date().toISOString(),
          created: true
        };
      }
    },
    {
      async execute() {
        return options.offerResult
          ? { accepted: false, reason: options.offerResult }
          : {
              accepted: true,
              newlyAccepted: true,
              orderId: "order-1",
              orderNumber: "KS-1",
              currency: "RUB",
              totalKopecks: "990000",
              walletAppliedKopecks: "0",
              externalDueKopecks: "990000"
            };
      }
    },
    {
      async execute(command) {
        payments.push(command);
        return {
          initialized: true,
          paymentUrl: "https://securepay.tinkoff.ru/pay",
          orderNumber: "KS-1",
          amountKopecks: "990000",
          currency: "RUB"
        };
      }
    },
    {
      publicToken: (orderId: string) => ({ token: `token-for-${orderId}`, sha256: "s".repeat(64) })
    },
    course
  );
  return { service, orders, payments };
}
