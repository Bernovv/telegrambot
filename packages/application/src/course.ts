import type {
  AcceptTelegramOfferCommand,
  AcceptTelegramOfferResult,
  CreateOrderCommand,
  CreateOrderResult,
  InitializeTelegramPaymentCommand,
  InitializeTelegramPaymentResult
} from "@ticket-platform/contracts";
import type { OrderReferenceGenerator } from "./orders.js";

/**
 * Онлайн-курс в отдельном боте: продажа доступа, уроки по одному в день, домашки через группу
 * кураторов.
 *
 * Деньги здесь не считаются и не хранятся: заказ, оферта и оплата идут через те же сервисы,
 * что и билеты. Модуль решает только, что человеку показать, когда отправить урок и куда
 * переслать его ответ.
 */

export interface CourseSettings {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly eventId: string;
  readonly lessonIntervalHours: number;
  readonly deliveryWindowStartHour: number;
  readonly deliveryWindowEndHour: number;
  readonly timezone: string;
  readonly homeworkReplyPromise: string | null;
}

/** Что продаётся прямо сейчас. null в цене или оферте — продажи не открыты. */
export interface CourseSaleOffer {
  readonly productId: string;
  readonly currency: string;
  readonly priceKopecks: bigint | null;
  readonly offerUrl: string | null;
  readonly salesOpen: boolean;
}

export interface CourseLessonItem {
  readonly id: string;
  readonly kind: "text" | "channel_message";
  readonly bodyText: string | null;
  readonly sourceChatId: string | null;
  readonly sourceMessageId: number | null;
  readonly fallbackMessageId: number | null;
}

export interface CourseLesson {
  readonly id: string;
  readonly position: number;
  readonly title: string;
  readonly homeworkPrompt: string | null;
  readonly items: readonly CourseLessonItem[];
}

export interface CourseEnrollmentView {
  readonly id: string;
  readonly status: "active" | "revoked";
  readonly nextLessonPosition: number;
  readonly grantedAt: Date;
}

// ---------------------------------------------------------------------------------------
// Расписание
// ---------------------------------------------------------------------------------------

/**
 * Когда должен уйти урок. Первый — сразу после оплаты, в любое время суток: человек только что
 * заплатил и ждёт. Каждый следующий — через интервал курса от оплаты, но только в окно
 * доставки: раньше начала окна урок ждёт его начала, позже конца — уходит в тот же день
 * за час до конца. Так уроки идут по календарным дням и не будят людей ночью.
 */
export function lessonDueAt(
  course: CourseSettings,
  grantedAt: Date,
  position: number
): Date {
  if (position <= 1) {
    return grantedAt;
  }
  const nominal = new Date(
    grantedAt.getTime() + (position - 1) * course.lessonIntervalHours * 3_600_000
  );
  return clampToDeliveryWindow(nominal, course);
}

export function clampToDeliveryWindow(at: Date, course: CourseSettings): Date {
  const minutes = localMinutesOfDay(at, course.timezone);
  const start = course.deliveryWindowStartHour * 60;
  const end = course.deliveryWindowEndHour * 60;
  const lastSlot = Math.max(start, end - 60);
  if (minutes < start) {
    return shiftToMinute(at, minutes, start);
  }
  if (minutes >= end) {
    return shiftToMinute(at, minutes, lastSlot);
  }
  return at;
}

export function isInsideDeliveryWindow(at: Date, course: CourseSettings): boolean {
  const minutes = localMinutesOfDay(at, course.timezone);
  return minutes >= course.deliveryWindowStartHour * 60
    && minutes < course.deliveryWindowEndHour * 60;
}

/** Ближайшее открытие окна доставки, если сейчас оно закрыто. */
export function nextDeliveryWindowStart(at: Date, course: CourseSettings): Date {
  if (isInsideDeliveryWindow(at, course)) {
    return at;
  }
  const minutes = localMinutesOfDay(at, course.timezone);
  const start = course.deliveryWindowStartHour * 60;
  return minutes < start
    ? shiftToMinute(at, minutes, start)
    : shiftToMinute(at, minutes, start + 24 * 60);
}

function shiftToMinute(at: Date, currentMinutes: number, targetMinutes: number): Date {
  const secondsIntoMinute = at.getUTCSeconds() * 1_000 + at.getUTCMilliseconds();
  return new Date(at.getTime() + (targetMinutes - currentMinutes) * 60_000 - secondsIntoMinute);
}

function localMinutesOfDay(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit"
  }).formatToParts(at);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  return hour * 60 + minute;
}

// ---------------------------------------------------------------------------------------
// Отправка в Telegram
// ---------------------------------------------------------------------------------------

export type CourseSendFailure =
  /** Человек заблокировал бота или удалил аккаунт: повторять бесполезно. */
  | "blocked"
  /** У человека закрыты голосовые и видеосообщения — кружок не дойдёт. */
  | "video_messages_forbidden"
  /** Сообщения в канале-хранилище больше нет. */
  | "source_missing"
  | "rate_limited"
  | "transient"
  /** Telegram отказал по другой причине — повтор не поможет. */
  | "rejected";

export type CourseSendResult =
  | { readonly ok: true; readonly messageId: number }
  | {
      readonly ok: false;
      readonly failure: CourseSendFailure;
      readonly retryAfterSeconds: number | null;
      readonly detail: string;
    };

export interface CourseButton {
  readonly text: string;
  readonly callbackData?: string;
  readonly url?: string;
}

export interface CourseMessenger {
  sendText(
    chatId: string,
    text: string,
    options?: {
      readonly buttons?: readonly (readonly CourseButton[])[];
      readonly replyToMessageId?: number;
      /** Показать постоянную клавиатуру ученика («Мои уроки», «Помощь»). */
      readonly studentKeyboard?: boolean;
    }
  ): Promise<CourseSendResult>;
  copyMessage(
    chatId: string,
    fromChatId: string,
    messageId: number,
    options: { readonly protect: boolean; readonly replyToMessageId?: number }
  ): Promise<CourseSendResult>;
}

// ---------------------------------------------------------------------------------------
// Выдача и закрытие доступа
// ---------------------------------------------------------------------------------------

export interface GrantedCourseAccess {
  readonly enrollmentId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly chatId: string;
  readonly displayName: string;
  readonly username: string | null;
  readonly outcome: "granted" | "reactivated" | "already_enrolled";
}

export interface RevokedCourseAccess {
  readonly enrollmentId: string;
  readonly orderNumber: string;
  readonly chatId: string;
}

export interface CourseAccessRepository {
  /** Разбирает оплаченные заказы курса, у которых ещё нет записи о выдаче. */
  grantPaidOrders(course: CourseSettings, at: Date, limit: number): Promise<readonly GrantedCourseAccess[]>;
  /** Закрывает доступы, чей заказ полностью возвращён. */
  revokeRefunded(course: CourseSettings, at: Date): Promise<readonly RevokedCourseAccess[]>;
}

// ---------------------------------------------------------------------------------------
// Уроки
// ---------------------------------------------------------------------------------------

export interface DueCourseEnrollment {
  readonly enrollmentId: string;
  readonly chatId: string;
  readonly position: number;
  readonly grantedAt: Date;
  readonly grantedSource: "payment" | "manual";
  readonly deliveryAttempts: number;
}

export interface RecordCourseDeliveryInput {
  readonly enrollmentId: string;
  readonly lessonId: string;
  readonly itemId: string | null;
  readonly deliveryKey: string;
  readonly outcome: "sent" | "fallback" | "skipped";
  readonly telegramMessageId: number | null;
  readonly detail: string | null;
  readonly sentAt: Date;
}

export interface CourseDeliveryRepository {
  /** Берёт учеников, которым пора отправлять урок, и ставит им аренду на время отправки. */
  claimDue(course: CourseSettings, at: Date, leaseSeconds: number, limit: number): Promise<readonly DueCourseEnrollment[]>;
  loadLesson(courseId: string, position: number): Promise<CourseLesson | null>;
  /** Есть ли у курса урок с этой или большей позицией: ждать ли продолжения. */
  hasLessonFrom(courseId: string, position: number): Promise<boolean>;
  deliveredKeys(enrollmentId: string, lessonId: string): Promise<ReadonlySet<string>>;
  recordDelivery(input: RecordCourseDeliveryInput): Promise<void>;
  advance(input: {
    readonly enrollmentId: string;
    readonly nextPosition: number;
    readonly nextDueAt: Date | null;
    readonly completedAt: Date | null;
    readonly at: Date;
  }): Promise<void>;
  postpone(input: {
    readonly enrollmentId: string;
    readonly retryAt: Date;
    readonly error: string | null;
    readonly countAttempt: boolean;
    readonly at: Date;
  }): Promise<void>;
  markBlocked(enrollmentId: string, at: Date, detail: string): Promise<void>;
}

export interface CourseLessonTexts {
  welcomeAfterPayment(course: CourseSettings): string;
  lessonHeader(lesson: CourseLesson): string;
  homework(lesson: CourseLesson, course: CourseSettings): string;
  videoMessagesForbidden(): string;
}

export interface CourseDeliveryReport {
  readonly enrollments: number;
  readonly lessonsCompleted: number;
  readonly messagesSent: number;
  readonly postponed: number;
  readonly blocked: number;
  readonly problems: readonly string[];
}

const DELIVERY_LEASE_SECONDS = 600;
const MAX_RETRY_SECONDS = 3_600;

export class CourseLessonDeliveryService {
  constructor(
    private readonly repository: CourseDeliveryRepository,
    private readonly messenger: CourseMessenger,
    private readonly texts: CourseLessonTexts,
    private readonly course: CourseSettings
  ) {}

  async runOnce(now: Date, limit = 20): Promise<CourseDeliveryReport> {
    const due = await this.repository.claimDue(this.course, now, DELIVERY_LEASE_SECONDS, limit);
    const report = {
      enrollments: due.length,
      lessonsCompleted: 0,
      messagesSent: 0,
      postponed: 0,
      blocked: 0,
      problems: [] as string[]
    };
    for (const enrollment of due) {
      await this.deliver(enrollment, now, report);
    }
    return report;
  }

  private async deliver(
    enrollment: DueCourseEnrollment,
    now: Date,
    report: {
      lessonsCompleted: number;
      messagesSent: number;
      postponed: number;
      blocked: number;
      problems: string[];
    }
  ): Promise<void> {
    // Первый урок уходит сразу, даже ночью: человек только что заплатил. Остальные — днём.
    if (enrollment.position > 1 && !isInsideDeliveryWindow(now, this.course)) {
      await this.repository.postpone({
        enrollmentId: enrollment.enrollmentId,
        retryAt: nextDeliveryWindowStart(now, this.course),
        error: null,
        countAttempt: false,
        at: now
      });
      report.postponed += 1;
      return;
    }

    const lesson = await this.repository.loadLesson(this.course.id, enrollment.position);
    if (!lesson) {
      // Урока с этим номером нет: либо курс кончился, либо следующий ещё не записан.
      // Ученик ждёт; когда урок добавят командой синхронизации, она его разбудит.
      const more = await this.repository.hasLessonFrom(this.course.id, enrollment.position + 1);
      await this.repository.advance({
        enrollmentId: enrollment.enrollmentId,
        nextPosition: more ? enrollment.position + 1 : enrollment.position,
        nextDueAt: more ? now : null,
        completedAt: more ? null : now,
        at: now
      });
      return;
    }

    const delivered = await this.repository.deliveredKeys(enrollment.enrollmentId, lesson.id);
    const parts = lessonParts(lesson, enrollment, this.texts, this.course);

    for (const part of parts) {
      if (delivered.has(part.key)) {
        continue;
      }
      const result = await this.sendPart(enrollment.chatId, part);
      if (result.ok) {
        await this.record(enrollment, lesson, part, "sent", result.messageId, null, now);
        report.messagesSent += 1;
        continue;
      }
      if (result.failure === "blocked") {
        await this.repository.markBlocked(enrollment.enrollmentId, now, result.detail);
        report.blocked += 1;
        return;
      }
      if (result.failure === "rate_limited" || result.failure === "transient") {
        const delaySeconds = result.retryAfterSeconds
          ?? Math.min(MAX_RETRY_SECONDS, 30 * 2 ** Math.min(enrollment.deliveryAttempts, 7));
        await this.repository.postpone({
          enrollmentId: enrollment.enrollmentId,
          retryAt: new Date(now.getTime() + delaySeconds * 1_000),
          error: result.detail,
          countAttempt: true,
          at: now
        });
        report.postponed += 1;
        return;
      }
      if (result.failure === "video_messages_forbidden") {
        const fallback = await this.sendFallback(enrollment.chatId, part);
        await this.record(
          enrollment,
          lesson,
          part,
          "fallback",
          fallback.ok ? fallback.messageId : null,
          result.detail,
          now
        );
        report.messagesSent += fallback.ok ? 1 : 0;
        continue;
      }
      // Сообщение пропало из канала или Telegram его не принял: остальное отправляем, а
      // пропуск записываем, чтобы его было видно.
      await this.record(enrollment, lesson, part, "skipped", null, result.detail, now);
      report.problems.push(
        `урок ${lesson.position}, ${part.key}: ${result.failure} — ${result.detail}`
      );
    }

    const nextPosition = enrollment.position + 1;
    const more = await this.repository.hasLessonFrom(this.course.id, nextPosition);
    let nextDueAt: Date | null = null;
    if (more) {
      const planned = lessonDueAt(this.course, enrollment.grantedAt, nextPosition);
      // После простоя расписание не догоняется пачкой: следующий урок не раньше, чем через
      // интервал от этого.
      nextDueAt = planned > now
        ? planned
        : clampToDeliveryWindow(
            new Date(now.getTime() + this.course.lessonIntervalHours * 3_600_000),
            this.course
          );
    }
    await this.repository.advance({
      enrollmentId: enrollment.enrollmentId,
      nextPosition,
      nextDueAt,
      completedAt: more ? null : now,
      at: now
    });
    report.lessonsCompleted += 1;
  }

  private sendPart(chatId: string, part: LessonPart): Promise<CourseSendResult> {
    if (part.text !== null) {
      return this.messenger.sendText(
        chatId,
        part.text,
        part.key === "welcome" ? { studentKeyboard: true } : undefined
      );
    }
    if (part.item?.sourceChatId && part.item.sourceMessageId) {
      return this.messenger.copyMessage(chatId, part.item.sourceChatId, part.item.sourceMessageId, {
        protect: true
      });
    }
    return Promise.resolve({
      ok: false,
      failure: "rejected",
      retryAfterSeconds: null,
      detail: "lesson item has nothing to send"
    });
  }

  private async sendFallback(chatId: string, part: LessonPart): Promise<CourseSendResult> {
    if (part.item?.sourceChatId && part.item.fallbackMessageId) {
      const copy = await this.messenger.copyMessage(
        chatId,
        part.item.sourceChatId,
        part.item.fallbackMessageId,
        { protect: true }
      );
      if (copy.ok) {
        return copy;
      }
    }
    return this.messenger.sendText(chatId, this.texts.videoMessagesForbidden());
  }

  private record(
    enrollment: DueCourseEnrollment,
    lesson: CourseLesson,
    part: LessonPart,
    outcome: "sent" | "fallback" | "skipped",
    telegramMessageId: number | null,
    detail: string | null,
    at: Date
  ): Promise<void> {
    return this.repository.recordDelivery({
      enrollmentId: enrollment.enrollmentId,
      lessonId: lesson.id,
      itemId: part.item?.id ?? null,
      deliveryKey: part.key,
      outcome,
      telegramMessageId,
      detail: detail === null ? null : detail.slice(0, 500),
      sentAt: at
    });
  }
}

interface LessonPart {
  readonly key: string;
  readonly text: string | null;
  readonly item: CourseLessonItem | null;
}

function lessonParts(
  lesson: CourseLesson,
  enrollment: DueCourseEnrollment,
  texts: CourseLessonTexts,
  course: CourseSettings
): readonly LessonPart[] {
  const parts: LessonPart[] = [];
  if (lesson.position === 1 && enrollment.grantedSource === "payment") {
    parts.push({ key: "welcome", text: texts.welcomeAfterPayment(course), item: null });
  }
  parts.push({ key: `lesson:${lesson.id}:header`, text: texts.lessonHeader(lesson), item: null });
  for (const item of lesson.items) {
    parts.push({
      key: `item:${item.id}`,
      text: item.kind === "text" ? item.bodyText : null,
      item
    });
  }
  if (lesson.homeworkPrompt) {
    parts.push({
      key: `lesson:${lesson.id}:homework`,
      text: texts.homework(lesson, course),
      item: null
    });
  }
  return parts;
}

/**
 * Урок по просьбе ученика («Мои уроки»). Журнал доставки не трогает: это повтор того, что
 * человек уже получил, а не плановая отправка.
 */
export async function resendCourseLesson(
  messenger: CourseMessenger,
  texts: CourseLessonTexts,
  course: CourseSettings,
  chatId: string,
  lesson: CourseLesson
): Promise<CourseSendResult> {
  let last: CourseSendResult = await messenger.sendText(chatId, texts.lessonHeader(lesson));
  if (!last.ok) {
    return last;
  }
  for (const item of lesson.items) {
    const result = item.kind === "text" && item.bodyText
      ? await messenger.sendText(chatId, item.bodyText)
      : item.sourceChatId && item.sourceMessageId
        ? await messenger.copyMessage(chatId, item.sourceChatId, item.sourceMessageId, {
            protect: true
          })
        : null;
    if (result && !result.ok) {
      if (result.failure === "video_messages_forbidden" && item.sourceChatId && item.fallbackMessageId) {
        await messenger.copyMessage(chatId, item.sourceChatId, item.fallbackMessageId, {
          protect: true
        });
        continue;
      }
      if (result.failure === "blocked" || result.failure === "rate_limited") {
        return result;
      }
    }
    if (result) {
      last = result;
    }
  }
  if (lesson.homeworkPrompt) {
    last = await messenger.sendText(chatId, texts.homework(lesson, course));
  }
  return last;
}

// ---------------------------------------------------------------------------------------
// Сообщения учеников и ответы кураторов
// ---------------------------------------------------------------------------------------

export type CourseMediaKind =
  | "video_note"
  | "video"
  | "photo"
  | "voice"
  | "audio"
  | "document"
  | "animation"
  | "text"
  | "other";

export interface IncomingCourseMessage {
  readonly userId: string;
  readonly chatId: string;
  readonly messageId: number;
  readonly mediaKind: CourseMediaKind;
  readonly textExcerpt: string | null;
  readonly displayName: string;
  readonly username: string | null;
  readonly receivedAt: Date;
}

export interface StudentMessageContext {
  readonly enrollmentId: string | null;
  readonly enrollmentActive: boolean;
  /** Последний полученный урок — домашка относится к нему. */
  readonly lastLesson: { readonly id: string; readonly position: number; readonly title: string; readonly hasHomework: boolean } | null;
  /** Когда человек писал боту в прошлый раз — чтобы не отвечать «получила» на каждое фото. */
  readonly previousMessageAt: Date | null;
}

export interface StoredStudentMessage {
  readonly id: string;
  readonly kind: "homework" | "question";
}

export interface CourseInboxRepository {
  studentContext(courseId: string, userId: string): Promise<StudentMessageContext>;
  recordStudentMessage(input: {
    readonly courseId: string;
    readonly message: IncomingCourseMessage;
    readonly enrollmentId: string | null;
    readonly lessonId: string | null;
    readonly kind: "homework" | "question";
  }): Promise<StoredStudentMessage | null>;
  markForwarded(input: {
    readonly studentMessageId: string;
    readonly curatorChatId: string;
    readonly headerMessageId: number | null;
    readonly copyMessageId: number | null;
    readonly error: string | null;
    readonly at: Date;
  }): Promise<void>;
  findByCuratorMessage(curatorChatId: string, messageId: number): Promise<{
    readonly studentMessageId: string;
    readonly studentChatId: string;
    readonly kind: "homework" | "question";
    readonly lessonPosition: number | null;
  } | null>;
  recordCuratorReply(input: {
    readonly studentMessageId: string;
    readonly curatorChatId: string;
    readonly curatorMessageId: number;
    readonly curatorTelegramUserId: string | null;
    readonly curatorName: string | null;
    readonly mediaKind: CourseMediaKind;
    readonly textExcerpt: string | null;
    readonly repliedAt: Date;
  }): Promise<string | null>;
  markReplyDelivered(input: {
    readonly replyId: string;
    readonly deliveredMessageId: number | null;
    readonly error: string | null;
    readonly at: Date;
  }): Promise<void>;
}

export interface CourseInboxTexts {
  curatorHeader(input: {
    readonly kind: "homework" | "question";
    readonly enrolled: boolean;
    readonly lesson: StudentMessageContext["lastLesson"];
    readonly displayName: string;
    readonly username: string | null;
  }): string;
  studentAcknowledgement(kind: "homework" | "question", course: CourseSettings): string;
  replyHeader(kind: "homework" | "question", lessonPosition: number | null): string;
  replyDelivered(): string;
  replyNotDelivered(detail: string): string;
}

const ACKNOWLEDGEMENT_QUIET_MS = 10 * 60_000;

export type StudentMessageOutcome =
  | { readonly kind: "forwarded"; readonly acknowledged: boolean }
  | { readonly kind: "duplicate" }
  | { readonly kind: "forward_failed"; readonly detail: string };

export class CourseInboxService {
  constructor(
    private readonly repository: CourseInboxRepository,
    private readonly messenger: CourseMessenger,
    private readonly texts: CourseInboxTexts,
    private readonly course: CourseSettings,
    private readonly curatorChatId: string
  ) {}

  async handleStudentMessage(message: IncomingCourseMessage): Promise<StudentMessageOutcome> {
    const context = await this.repository.studentContext(this.course.id, message.userId);
    const kind = context.enrollmentActive && context.lastLesson?.hasHomework
      ? "homework"
      : "question";
    const stored = await this.repository.recordStudentMessage({
      courseId: this.course.id,
      message,
      enrollmentId: context.enrollmentId,
      lessonId: kind === "homework" ? context.lastLesson?.id ?? null : null,
      kind
    });
    if (!stored) {
      return { kind: "duplicate" };
    }

    const header = await this.messenger.sendText(
      this.curatorChatId,
      this.texts.curatorHeader({
        kind,
        enrolled: context.enrollmentActive,
        lesson: context.lastLesson,
        displayName: message.displayName,
        username: message.username
      })
    );
    const copy = await this.messenger.copyMessage(
      this.curatorChatId,
      message.chatId,
      message.messageId,
      {
        protect: false,
        ...(header.ok ? { replyToMessageId: header.messageId } : {})
      }
    );
    const error = !header.ok ? header.detail : !copy.ok ? copy.detail : null;
    await this.repository.markForwarded({
      studentMessageId: stored.id,
      curatorChatId: this.curatorChatId,
      headerMessageId: header.ok ? header.messageId : null,
      copyMessageId: copy.ok ? copy.messageId : null,
      error: error === null ? null : error.slice(0, 500),
      at: message.receivedAt
    });
    if (!header.ok && !copy.ok) {
      return { kind: "forward_failed", detail: error ?? "unknown" };
    }

    const quiet = context.previousMessageAt !== null
      && message.receivedAt.getTime() - context.previousMessageAt.getTime() < ACKNOWLEDGEMENT_QUIET_MS;
    if (!quiet) {
      await this.messenger.sendText(
        message.chatId,
        this.texts.studentAcknowledgement(kind, this.course)
      );
    }
    return { kind: "forwarded", acknowledged: !quiet };
  }

  /**
   * Реплай куратора в группе. Ответ уходит ученику копией — текстом, голосом или кружком, как
   * его записали. Всё, что в группе не реплай на сообщение бота, бот не трогает: там можно
   * обсуждать между собой.
   */
  async handleCuratorReply(input: {
    readonly curatorChatId: string;
    readonly curatorMessageId: number;
    readonly replyToMessageId: number;
    readonly curatorTelegramUserId: string | null;
    readonly curatorName: string | null;
    readonly mediaKind: CourseMediaKind;
    readonly textExcerpt: string | null;
    readonly repliedAt: Date;
  }): Promise<"delivered" | "not_found" | "duplicate" | "failed"> {
    if (input.curatorChatId !== this.curatorChatId) {
      return "not_found";
    }
    const original = await this.repository.findByCuratorMessage(
      input.curatorChatId,
      input.replyToMessageId
    );
    if (!original) {
      return "not_found";
    }
    const replyId = await this.repository.recordCuratorReply({
      studentMessageId: original.studentMessageId,
      curatorChatId: input.curatorChatId,
      curatorMessageId: input.curatorMessageId,
      curatorTelegramUserId: input.curatorTelegramUserId,
      curatorName: input.curatorName,
      mediaKind: input.mediaKind,
      textExcerpt: input.textExcerpt,
      repliedAt: input.repliedAt
    });
    if (!replyId) {
      return "duplicate";
    }

    await this.messenger.sendText(
      original.studentChatId,
      this.texts.replyHeader(original.kind, original.lessonPosition)
    );
    const copy = await this.messenger.copyMessage(
      original.studentChatId,
      input.curatorChatId,
      input.curatorMessageId,
      { protect: false }
    );
    await this.repository.markReplyDelivered({
      replyId,
      deliveredMessageId: copy.ok ? copy.messageId : null,
      error: copy.ok ? null : copy.detail.slice(0, 500),
      at: input.repliedAt
    });
    await this.messenger.sendText(
      input.curatorChatId,
      copy.ok ? this.texts.replyDelivered() : this.texts.replyNotDelivered(copy.detail),
      { replyToMessageId: input.curatorMessageId }
    );
    return copy.ok ? "delivered" : "failed";
  }
}

// ---------------------------------------------------------------------------------------
// Покупка
// ---------------------------------------------------------------------------------------

export interface CourseOrderView {
  readonly orderId: string;
  readonly status: "awaiting_offer" | "awaiting_payment" | "payment_processing";
}

export interface CoursePurchaseRepository {
  loadSaleOffer(course: CourseSettings, at: Date): Promise<CourseSaleOffer | null>;
  findEnrollment(courseId: string, userId: string): Promise<CourseEnrollmentView | null>;
  /** Незакрытый заказ этого курса у человека: чтобы не плодить новый на каждое нажатие. */
  findOpenOrder(course: CourseSettings, userId: string, at: Date): Promise<CourseOrderView | null>;
}

export interface OrderCreator {
  execute(command: CreateOrderCommand): Promise<CreateOrderResult>;
}

export interface OfferAcceptor {
  execute(command: AcceptTelegramOfferCommand): Promise<AcceptTelegramOfferResult>;
}

export interface PaymentInitializer {
  execute(command: InitializeTelegramPaymentCommand): Promise<InitializeTelegramPaymentResult>;
}

export type CoursePurchaseStep =
  | { readonly kind: "already_enrolled" }
  | { readonly kind: "sales_closed" }
  | { readonly kind: "phone_required" }
  | {
      readonly kind: "offer";
      readonly publicToken: string;
      readonly offerUrl: string;
      readonly priceKopecks: bigint;
    }
  | {
      readonly kind: "payment";
      readonly paymentUrl: string;
      readonly amountKopecks: string;
      readonly orderNumber: string;
    }
  | { readonly kind: "payment_pending" }
  | { readonly kind: "payment_unavailable" }
  | { readonly kind: "order_expired" };

export interface CourseBuyer {
  readonly userId: string;
  readonly chatId: string;
  readonly phoneConfirmed: boolean;
}

export class CoursePurchaseService {
  constructor(
    private readonly repository: CoursePurchaseRepository,
    private readonly orders: OrderCreator,
    private readonly offers: OfferAcceptor,
    private readonly payments: PaymentInitializer | undefined,
    private readonly references: Pick<OrderReferenceGenerator, "publicToken">,
    private readonly course: CourseSettings
  ) {}

  /** «Хочу на курс»: что показать дальше — оферту, оплату или «доступ уже открыт». */
  async begin(buyer: CourseBuyer, nonce: string, updateId: string, at: Date): Promise<CoursePurchaseStep> {
    const enrollment = await this.repository.findEnrollment(this.course.id, buyer.userId);
    if (enrollment?.status === "active") {
      return { kind: "already_enrolled" };
    }
    const offer = await this.repository.loadSaleOffer(this.course, at);
    if (
      !offer
      || !offer.salesOpen
      || offer.priceKopecks === null
      || offer.offerUrl === null
      || !this.payments
    ) {
      return { kind: "sales_closed" };
    }
    if (!buyer.phoneConfirmed) {
      return { kind: "phone_required" };
    }

    const open = await this.repository.findOpenOrder(this.course, buyer.userId, at);
    if (open) {
      const publicToken = this.references.publicToken(open.orderId).token;
      if (open.status === "awaiting_offer") {
        return { kind: "offer", publicToken, offerUrl: offer.offerUrl, priceKopecks: offer.priceKopecks };
      }
      return this.pay(buyer, publicToken, updateId, at);
    }

    let created: CreateOrderResult;
    try {
      created = await this.orders.execute({
        idempotencyKey: `course:${this.course.id}:${buyer.userId}:${nonce}`,
        userId: buyer.userId,
        eventId: this.course.eventId,
        currency: offer.currency,
        items: [{ productId: offer.productId, quantity: 1 }],
        wallet: { mode: "none" },
        source: "course_bot",
        channel: "telegram",
        createdAt: at
      });
    } catch {
      // Продажи закрыты, курс снят с публикации, оферта не заведена — для человека это одно
      // и то же: записаться сейчас нельзя.
      return { kind: "sales_closed" };
    }
    if (created.status === "awaiting_offer") {
      return {
        kind: "offer",
        publicToken: created.publicToken,
        offerUrl: offer.offerUrl,
        priceKopecks: BigInt(created.externalDueKopecks)
      };
    }
    return this.pay(buyer, created.publicToken, updateId, at);
  }

  /** «Принимаю условия»: согласие записывается, и сразу готовится ссылка на оплату. */
  async acceptOffer(
    buyer: CourseBuyer,
    publicToken: string,
    callback: { readonly updateId: string; readonly callbackQueryId: string; readonly messageId: string | null },
    at: Date
  ): Promise<CoursePurchaseStep> {
    const accepted = await this.offers.execute({
      channel: "telegram",
      publicOrderToken: publicToken,
      senderExternalUserId: buyer.chatId,
      updateId: callback.updateId,
      callbackQueryId: callback.callbackQueryId,
      messageId: callback.messageId,
      acceptedAt: at
    });
    if (!accepted.accepted) {
      if (accepted.reason === "order_not_acceptable") {
        // Оферта уже принята раньше, заказ ждёт оплаты — ведём туда же.
        return this.pay(buyer, publicToken, callback.updateId, at);
      }
      return accepted.reason === "order_expired"
        ? { kind: "order_expired" }
        : { kind: "payment_unavailable" };
    }
    return this.pay(buyer, publicToken, callback.updateId, at);
  }

  async pay(buyer: CourseBuyer, publicToken: string, updateId: string, at: Date): Promise<CoursePurchaseStep> {
    if (!this.payments) {
      return { kind: "sales_closed" };
    }
    const enrollment = await this.repository.findEnrollment(this.course.id, buyer.userId);
    if (enrollment?.status === "active") {
      return { kind: "already_enrolled" };
    }
    const payment = await this.payments.execute({
      channel: "telegram",
      publicOrderToken: publicToken,
      senderExternalUserId: buyer.chatId,
      updateId,
      requestedAt: at
    });
    if (payment.initialized) {
      return {
        kind: "payment",
        paymentUrl: payment.paymentUrl,
        amountKopecks: payment.amountKopecks,
        orderNumber: payment.orderNumber
      };
    }
    if (payment.reason === "initialization_in_progress") {
      return { kind: "payment_pending" };
    }
    if (payment.reason === "order_not_found") {
      return { kind: "order_expired" };
    }
    return { kind: "payment_unavailable" };
  }
}

// ---------------------------------------------------------------------------------------
// Напоминания тем, кто не дошёл до оплаты
// ---------------------------------------------------------------------------------------

export interface DueCoursePaymentReminder {
  readonly orderId: string;
  readonly chatId: string;
  readonly status: "awaiting_offer" | "awaiting_payment" | "payment_processing";
  readonly reminder: "first" | "last";
}

export interface CourseReminderRepository {
  claimDue(course: CourseSettings, at: Date, limit: number): Promise<readonly DueCoursePaymentReminder[]>;
  record(orderId: string, reminder: "first" | "last", outcome: "sent" | "failed", at: Date): Promise<void>;
}

export interface CourseReminderTexts {
  reminder(kind: "first" | "last", course: CourseSettings): string;
  continueButton(): string;
}

/** Кнопки бота. Длина callback_data у Telegram — до 64 байт, токен заказа — 43 символа. */
export const COURSE_CALLBACK = {
  enroll: "c:enroll",
  about: "c:about",
  lessons: "c:lessons",
  accept: (publicToken: string) => `c:accept:${publicToken}`,
  pay: (publicToken: string) => `c:pay:${publicToken}`,
  lesson: (position: number) => `c:lesson:${position}`
} as const;

export class CoursePaymentReminderService {
  constructor(
    private readonly repository: CourseReminderRepository,
    private readonly messenger: CourseMessenger,
    private readonly texts: CourseReminderTexts,
    private readonly references: Pick<OrderReferenceGenerator, "publicToken">,
    private readonly course: CourseSettings
  ) {}

  async runOnce(now: Date, limit = 20): Promise<number> {
    if (!isInsideDeliveryWindow(now, this.course)) {
      return 0;
    }
    const due = await this.repository.claimDue(this.course, now, limit);
    let sent = 0;
    for (const reminder of due) {
      const token = this.references.publicToken(reminder.orderId).token;
      const result = await this.messenger.sendText(
        reminder.chatId,
        this.texts.reminder(reminder.reminder, this.course),
        {
          buttons: [[{
            text: this.texts.continueButton(),
            callbackData: reminder.status === "awaiting_offer"
              ? COURSE_CALLBACK.accept(token)
              : COURSE_CALLBACK.pay(token)
          }]]
        }
      );
      await this.repository.record(
        reminder.orderId,
        reminder.reminder,
        result.ok ? "sent" : "failed",
        now
      );
      sent += result.ok ? 1 : 0;
    }
    return sent;
  }
}
