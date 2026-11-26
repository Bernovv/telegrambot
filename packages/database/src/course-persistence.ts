import type {
  CourseAccessRepository,
  CourseDeliveryRepository,
  CourseEnrollmentView,
  CourseInboxRepository,
  CourseLesson,
  CourseMediaKind,
  CourseOrderView,
  CoursePurchaseRepository,
  CourseReminderRepository,
  CourseSaleOffer,
  CourseSettings,
  DueCourseEnrollment,
  DueCoursePaymentReminder,
  GrantedCourseAccess,
  IdGenerator,
  IncomingCourseMessage,
  RecordCourseDeliveryInput,
  RevokedCourseAccess,
  StoredStudentMessage,
  StudentMessageContext
} from "@ticket-platform/application";
import {
  PostgresUnitOfWork,
  TransactionSession,
  type SqlConnectionPool,
  type SqlQueryResult
} from "./postgres.js";

interface CourseRow {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly event_id: string;
  readonly lesson_interval_hours: number;
  readonly delivery_window_start_hour: number;
  readonly delivery_window_end_hour: number;
  readonly timezone: string;
  readonly homework_reply_promise: string | null;
}

interface SaleOfferRow {
  readonly product_id: string;
  readonly currency: string;
  readonly price_kopecks: string | null;
  readonly offer_url: string | null;
  readonly sales_open: boolean;
}

interface EnrollmentRow {
  readonly id: string;
  readonly status: "active" | "revoked";
  readonly next_lesson_position: number;
  readonly granted_at: Date;
}

interface LessonRow {
  readonly id: string;
  readonly position: number;
  readonly title: string;
  readonly homework_prompt: string | null;
}

interface LessonItemRow {
  readonly id: string;
  readonly kind: "text" | "channel_message";
  readonly body_text: string | null;
  readonly source_chat_id: string | null;
  readonly source_message_id: number | null;
  readonly fallback_message_id: number | null;
}

/** Курс по коду из .env. null — курс не заведён, бот без него работать не может. */
export async function findCourseByCode(
  pool: SqlConnectionPool,
  code: string
): Promise<CourseSettings | null> {
  const result = await query<CourseRow>(
    pool,
    `select
       id, code, title, event_id, lesson_interval_hours,
       delivery_window_start_hour, delivery_window_end_hour, timezone, homework_reply_promise
     from public.courses
     where code = $1`,
    [code]
  );
  const row = result.rows[0];
  return row ? mapCourse(row) : null;
}

function mapCourse(row: CourseRow): CourseSettings {
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    eventId: row.event_id,
    lessonIntervalHours: row.lesson_interval_hours,
    deliveryWindowStartHour: row.delivery_window_start_hour,
    deliveryWindowEndHour: row.delivery_window_end_hour,
    timezone: row.timezone,
    homeworkReplyPromise: row.homework_reply_promise
  };
}

export class PostgresCoursePurchaseRepository implements CoursePurchaseRepository {
  constructor(private readonly pool: SqlConnectionPool) {}

  async loadSaleOffer(course: CourseSettings, at: Date): Promise<CourseSaleOffer | null> {
    const result = await query<SaleOfferRow>(
      this.pool,
      `select
         product.id as product_id,
         product.currency,
         (
           select rule.unit_price_kopecks::text
           from public.pricing_rules rule
           where rule.product_id = product.id
             and rule.is_active
             and rule.currency = product.currency
             and rule.minimum_quantity <= 1
             and (rule.maximum_quantity is null or rule.maximum_quantity >= 1)
             and (rule.valid_from is null or rule.valid_from <= $2::timestamptz)
             and (rule.valid_until is null or rule.valid_until > $2::timestamptz)
           order by rule.priority desc, rule.specificity desc, rule.valid_from desc nulls last, rule.id
           limit 1
         ) as price_kopecks,
         offer.public_url as offer_url,
         (
           events.status = 'published'
           and (events.sales_starts_at is null or events.sales_starts_at <= $2::timestamptz)
           and (events.sales_ends_at is null or events.sales_ends_at > $2::timestamptz)
         ) as sales_open
       from public.events events
       join public.ticket_products product
         on product.event_id = events.id
        and product.is_active
       left join public.offer_versions offer
         on offer.id = events.active_offer_version_id
        and offer.is_active
       where events.id = $1
       order by product.sort_order, product.created_at, product.id
       limit 1`,
      [course.eventId, at]
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return {
      productId: row.product_id,
      currency: row.currency,
      priceKopecks: row.price_kopecks === null ? null : BigInt(row.price_kopecks),
      offerUrl: row.offer_url,
      salesOpen: row.sales_open
    };
  }

  async findEnrollment(courseId: string, userId: string): Promise<CourseEnrollmentView | null> {
    const result = await query<EnrollmentRow>(
      this.pool,
      `select id, status, next_lesson_position, granted_at
       from public.course_enrollments
       where course_id = $1 and user_id = $2`,
      [courseId, userId]
    );
    const row = result.rows[0];
    return row
      ? {
          id: row.id,
          status: row.status,
          nextLessonPosition: row.next_lesson_position,
          grantedAt: row.granted_at
        }
      : null;
  }

  async findOpenOrder(
    course: CourseSettings,
    userId: string,
    at: Date
  ): Promise<CourseOrderView | null> {
    const result = await query<{ readonly id: string; readonly status: CourseOrderView["status"] }>(
      this.pool,
      `select id, status
       from public.orders
       where user_id = $1
         and event_id = $2
         and status in ('awaiting_offer', 'awaiting_payment', 'payment_processing')
         and (status = 'payment_processing' or expires_at > $3)
       order by created_at desc, id desc
       limit 1`,
      [userId, course.eventId, at]
    );
    const row = result.rows[0];
    return row ? { orderId: row.id, status: row.status } : null;
  }
}

interface PaidOrderRow {
  readonly id: string;
  readonly number: string;
  readonly user_id: string;
  readonly chat_id: string | null;
  readonly username: string | null;
  readonly display_name: string;
}

export class PostgresCourseAccessRepository implements CourseAccessRepository {
  private readonly session = new TransactionSession();
  private readonly unitOfWork: PostgresUnitOfWork;

  constructor(
    private readonly pool: SqlConnectionPool,
    private readonly idGenerator: IdGenerator
  ) {
    this.unitOfWork = new PostgresUnitOfWork(pool, this.session);
  }

  grantPaidOrders(
    course: CourseSettings,
    at: Date,
    limit: number
  ): Promise<readonly GrantedCourseAccess[]> {
    return this.unitOfWork.transact(async () => {
      const orders = await this.session.query<PaidOrderRow>(
        `select
           orders.id,
           orders.number,
           orders.user_id,
           identity.external_user_id as chat_id,
           identity.username,
           coalesce(
             nullif(btrim(concat_ws(' ', users.first_name, users.last_name)), ''),
             users.display_name,
             identity.username,
             'Без имени'
           ) as display_name
         from public.orders orders
         join public.users users on users.id = orders.user_id
         left join lateral (
           select external_user_id, username
           from public.messenger_identities
           where user_id = orders.user_id and channel = 'telegram'
           order by last_seen_at desc, id
           limit 1
         ) identity on true
         where orders.event_id = $1
           and orders.status in ('paid', 'partially_refunded')
           and not exists (
             select 1 from public.course_order_grants grant_row
             where grant_row.order_id = orders.id
           )
         order by orders.paid_at nulls last, orders.id
         for update of orders skip locked
         limit $2`,
        [course.eventId, limit]
      );

      const granted: GrantedCourseAccess[] = [];
      for (const order of orders.rows) {
        if (!order.chat_id) {
          // Заказ без Telegram — например, оформлен в панели на человека, который бот не
          // запускал. Доступ выдадут, когда он напишет боту; до тех пор заказ ждёт.
          continue;
        }
        const existing = await this.session.query<{ readonly id: string; readonly status: string }>(
          `select id, status
           from public.course_enrollments
           where course_id = $1 and user_id = $2
           for update`,
          [course.id, order.user_id]
        );
        const current = existing.rows[0];
        let enrollmentId: string;
        let outcome: GrantedCourseAccess["outcome"];
        if (!current) {
          enrollmentId = this.idGenerator.newId();
          outcome = "granted";
          await this.session.query(
            `insert into public.course_enrollments (
               id, course_id, user_id, order_id, telegram_chat_id, status, granted_source,
               granted_at, next_lesson_position, next_lesson_due_at, created_at, updated_at
             ) values ($1, $2, $3, $4, $5, 'active', 'payment', $6, 1, $6, $6, $6)`,
            [enrollmentId, course.id, order.user_id, order.id, order.chat_id, at]
          );
        } else if (current.status === "revoked") {
          // Вернул деньги и купил снова: продолжает с того урока, на котором остановился.
          enrollmentId = current.id;
          outcome = "reactivated";
          await this.session.query(
            `update public.course_enrollments
             set status = 'active',
                 revoked_at = null,
                 revoked_reason = null,
                 order_id = $2,
                 granted_source = 'payment',
                 telegram_chat_id = $3,
                 next_lesson_due_at = $4,
                 completed_at = null,
                 bot_blocked_at = null,
                 retry_at = null,
                 delivery_attempts = 0,
                 last_error = null,
                 updated_at = $4
             where id = $1`,
            [current.id, order.id, order.chat_id, at]
          );
        } else {
          // Доступ уже был, а заплатили ещё раз. Деньги не трогаем — о двойной оплате
          // говорим организаторам, вернуть её — их решение.
          enrollmentId = current.id;
          outcome = "already_enrolled";
        }
        await this.session.query(
          `insert into public.course_order_grants (
             order_id, course_id, enrollment_id, outcome, processed_at
           ) values ($1, $2, $3, $4, $5)`,
          [order.id, course.id, enrollmentId, outcome, at]
        );
        granted.push({
          enrollmentId,
          orderId: order.id,
          orderNumber: order.number,
          chatId: order.chat_id,
          displayName: order.display_name,
          username: order.username,
          outcome
        });
      }
      return granted;
    });
  }

  async revokeRefunded(course: CourseSettings, at: Date): Promise<readonly RevokedCourseAccess[]> {
    const result = await query<{
      readonly id: string;
      readonly number: string;
      readonly telegram_chat_id: string;
    }>(
      this.pool,
      `update public.course_enrollments enrollment
       set status = 'revoked',
           revoked_at = $2,
           revoked_reason = 'order_refunded',
           next_lesson_due_at = null,
           retry_at = null,
           updated_at = $2
       from public.orders orders
       where orders.id = enrollment.order_id
         and enrollment.course_id = $1
         and enrollment.status = 'active'
         and orders.status = 'refunded'
       returning enrollment.id, orders.number, enrollment.telegram_chat_id`,
      [course.id, at]
    );
    return result.rows.map((row) => ({
      enrollmentId: row.id,
      orderNumber: row.number,
      chatId: row.telegram_chat_id
    }));
  }
}

interface DueEnrollmentRow {
  readonly id: string;
  readonly telegram_chat_id: string;
  readonly next_lesson_position: number;
  readonly granted_at: Date;
  readonly granted_source: "payment" | "manual";
  readonly delivery_attempts: number;
}

export class PostgresCourseDeliveryRepository implements CourseDeliveryRepository {
  constructor(private readonly pool: SqlConnectionPool) {}

  async claimDue(
    course: CourseSettings,
    at: Date,
    leaseSeconds: number,
    limit: number
  ): Promise<readonly DueCourseEnrollment[]> {
    const result = await query<DueEnrollmentRow>(
      this.pool,
      `with due as (
         select id
         from public.course_enrollments
         where course_id = $1
           and status = 'active'
           and bot_blocked_at is null
           and next_lesson_due_at is not null
           and next_lesson_due_at <= $2::timestamptz
           and (retry_at is null or retry_at <= $2::timestamptz)
         order by next_lesson_due_at, id
         for update skip locked
         limit $3
       )
       update public.course_enrollments enrollment
       set retry_at = $2::timestamptz + make_interval(secs => $4::integer),
           updated_at = $2::timestamptz
       from due
       where enrollment.id = due.id
       returning
         enrollment.id,
         enrollment.telegram_chat_id,
         enrollment.next_lesson_position,
         enrollment.granted_at,
         enrollment.granted_source,
         enrollment.delivery_attempts`,
      [course.id, at, limit, leaseSeconds]
    );
    return result.rows
      .map((row) => ({
        enrollmentId: row.id,
        chatId: row.telegram_chat_id,
        position: row.next_lesson_position,
        grantedAt: row.granted_at,
        grantedSource: row.granted_source,
        deliveryAttempts: row.delivery_attempts
      }))
      .sort((left, right) => left.position - right.position);
  }

  loadLesson(courseId: string, position: number): Promise<CourseLesson | null> {
    return loadLesson(this.pool, courseId, position);
  }

  async hasLessonFrom(courseId: string, position: number): Promise<boolean> {
    const result = await query<{ readonly found: boolean }>(
      this.pool,
      `select exists (
         select 1 from public.course_lessons
         where course_id = $1 and position >= $2 and is_active
       ) as found`,
      [courseId, position]
    );
    return result.rows[0]?.found ?? false;
  }

  async deliveredKeys(enrollmentId: string, lessonId: string): Promise<ReadonlySet<string>> {
    const result = await query<{ readonly delivery_key: string }>(
      this.pool,
      `select delivery_key
       from public.course_deliveries
       where enrollment_id = $1 and lesson_id = $2`,
      [enrollmentId, lessonId]
    );
    return new Set(result.rows.map((row) => row.delivery_key));
  }

  async recordDelivery(input: RecordCourseDeliveryInput): Promise<void> {
    await query(
      this.pool,
      `insert into public.course_deliveries (
         id, enrollment_id, lesson_id, item_id, delivery_key, outcome,
         telegram_message_id, detail, sent_at
       ) values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (enrollment_id, delivery_key) do nothing`,
      [
        input.enrollmentId,
        input.lessonId,
        input.itemId,
        input.deliveryKey,
        input.outcome,
        input.telegramMessageId,
        input.detail,
        input.sentAt
      ]
    );
  }

  async advance(input: {
    readonly enrollmentId: string;
    readonly nextPosition: number;
    readonly nextDueAt: Date | null;
    readonly completedAt: Date | null;
    readonly at: Date;
  }): Promise<void> {
    await query(
      this.pool,
      `update public.course_enrollments
       set next_lesson_position = $2,
           next_lesson_due_at = $3,
           completed_at = $4,
           retry_at = null,
           delivery_attempts = 0,
           last_error = null,
           updated_at = $5
       where id = $1`,
      [input.enrollmentId, input.nextPosition, input.nextDueAt, input.completedAt, input.at]
    );
  }

  async postpone(input: {
    readonly enrollmentId: string;
    readonly retryAt: Date;
    readonly error: string | null;
    readonly countAttempt: boolean;
    readonly at: Date;
  }): Promise<void> {
    await query(
      this.pool,
      `update public.course_enrollments
       set retry_at = $2,
           last_error = coalesce($3, last_error),
           delivery_attempts = least(1000, delivery_attempts + case when $4::boolean then 1 else 0 end),
           updated_at = $5
       where id = $1`,
      [
        input.enrollmentId,
        input.retryAt,
        input.error === null ? null : input.error.slice(0, 500),
        input.countAttempt,
        input.at
      ]
    );
  }

  async markBlocked(enrollmentId: string, at: Date, detail: string): Promise<void> {
    await query(
      this.pool,
      `update public.course_enrollments
       set bot_blocked_at = $2,
           retry_at = null,
           last_error = $3,
           updated_at = $2
       where id = $1`,
      [enrollmentId, at, detail.slice(0, 500)]
    );
  }
}

export async function loadLesson(
  pool: SqlConnectionPool,
  courseId: string,
  position: number
): Promise<CourseLesson | null> {
  const lessons = await query<LessonRow>(
    pool,
    `select id, position, title, homework_prompt
     from public.course_lessons
     where course_id = $1 and position = $2 and is_active`,
    [courseId, position]
  );
  const lesson = lessons.rows[0];
  if (!lesson) {
    return null;
  }
  const items = await query<LessonItemRow>(
    pool,
    `select id, kind, body_text, source_chat_id, source_message_id, fallback_message_id
     from public.course_lesson_items
     where lesson_id = $1 and is_active
     order by position`,
    [lesson.id]
  );
  return {
    id: lesson.id,
    position: lesson.position,
    title: lesson.title,
    homeworkPrompt: lesson.homework_prompt,
    items: items.rows.map((item) => ({
      id: item.id,
      kind: item.kind,
      bodyText: item.body_text,
      sourceChatId: item.source_chat_id,
      sourceMessageId: item.source_message_id,
      fallbackMessageId: item.fallback_message_id
    }))
  };
}

/** Уроки, которые ученик уже получил, — для меню «Мои уроки». */
export async function listOpenedLessons(
  pool: SqlConnectionPool,
  courseId: string,
  userId: string
): Promise<readonly { readonly position: number; readonly title: string }[]> {
  const result = await query<{ readonly position: number; readonly title: string }>(
    pool,
    `select lesson.position, lesson.title
     from public.course_enrollments enrollment
     join public.course_lessons lesson
       on lesson.course_id = enrollment.course_id
      and lesson.is_active
      and lesson.position between 1 and enrollment.next_lesson_position - 1
     where enrollment.course_id = $1
       and enrollment.user_id = $2
       and enrollment.status = 'active'
     order by lesson.position`,
    [courseId, userId]
  );
  return result.rows;
}

export class PostgresCourseInboxRepository implements CourseInboxRepository {
  constructor(private readonly pool: SqlConnectionPool) {}

  async studentContext(courseId: string, userId: string): Promise<StudentMessageContext> {
    const result = await query<{
      readonly enrollment_id: string | null;
      readonly enrollment_status: string | null;
      readonly lesson_id: string | null;
      readonly lesson_position: number | null;
      readonly lesson_title: string | null;
      readonly has_homework: boolean | null;
      readonly previous_message_at: Date | null;
    }>(
      this.pool,
      `select
         enrollment.id as enrollment_id,
         enrollment.status as enrollment_status,
         lesson.id as lesson_id,
         lesson.position as lesson_position,
         lesson.title as lesson_title,
         lesson.homework_prompt is not null as has_homework,
         (
           select max(message.received_at)
           from public.course_student_messages message
           where message.course_id = $1 and message.user_id = $2
         ) as previous_message_at
       from (select 1) as anchor
       left join public.course_enrollments enrollment
         on enrollment.course_id = $1 and enrollment.user_id = $2
       left join lateral (
         select id, position, title, homework_prompt
         from public.course_lessons
         where course_id = $1
           and is_active
           and position between 1 and enrollment.next_lesson_position - 1
         order by position desc
         limit 1
       ) lesson on true`,
      [courseId, userId]
    );
    const row = result.rows[0];
    return {
      enrollmentId: row?.enrollment_id ?? null,
      enrollmentActive: row?.enrollment_status === "active",
      lastLesson: row?.lesson_id && row.lesson_position !== null && row.lesson_title !== null
        ? {
            id: row.lesson_id,
            position: row.lesson_position,
            title: row.lesson_title,
            hasHomework: row.has_homework ?? false
          }
        : null,
      previousMessageAt: row?.previous_message_at ?? null
    };
  }

  async recordStudentMessage(input: {
    readonly courseId: string;
    readonly message: IncomingCourseMessage;
    readonly enrollmentId: string | null;
    readonly lessonId: string | null;
    readonly kind: "homework" | "question";
  }): Promise<StoredStudentMessage | null> {
    const result = await query<{ readonly id: string; readonly kind: "homework" | "question" }>(
      this.pool,
      `insert into public.course_student_messages (
         id, course_id, user_id, enrollment_id, lesson_id, kind, telegram_chat_id,
         telegram_message_id, media_kind, text_excerpt, received_at
       ) values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (course_id, telegram_chat_id, telegram_message_id) do nothing
       returning id, kind`,
      [
        input.courseId,
        input.message.userId,
        input.enrollmentId,
        input.lessonId,
        input.kind,
        input.message.chatId,
        input.message.messageId,
        input.message.mediaKind,
        excerpt(input.message.textExcerpt),
        input.message.receivedAt
      ]
    );
    return result.rows[0] ?? null;
  }

  async markForwarded(input: {
    readonly studentMessageId: string;
    readonly curatorChatId: string;
    readonly headerMessageId: number | null;
    readonly copyMessageId: number | null;
    readonly error: string | null;
    readonly at: Date;
  }): Promise<void> {
    await query(
      this.pool,
      `update public.course_student_messages
       set curator_chat_id = $2,
           curator_header_message_id = $3,
           curator_copy_message_id = $4,
           forward_error = $5,
           forwarded_at = case when $4::integer is null and $3::integer is null then null else $6::timestamptz end
       where id = $1`,
      [
        input.studentMessageId,
        input.curatorChatId,
        input.headerMessageId,
        input.copyMessageId,
        input.error,
        input.at
      ]
    );
  }

  async findByCuratorMessage(curatorChatId: string, messageId: number): Promise<{
    readonly studentMessageId: string;
    readonly studentChatId: string;
    readonly kind: "homework" | "question";
    readonly lessonPosition: number | null;
  } | null> {
    const result = await query<{
      readonly id: string;
      readonly telegram_chat_id: string;
      readonly kind: "homework" | "question";
      readonly lesson_position: number | null;
    }>(
      this.pool,
      `select message.id, message.telegram_chat_id, message.kind, lesson.position as lesson_position
       from public.course_student_messages message
       left join public.course_lessons lesson on lesson.id = message.lesson_id
       where message.curator_chat_id = $1
         and (message.curator_header_message_id = $2 or message.curator_copy_message_id = $2)
       order by message.received_at desc
       limit 1`,
      [curatorChatId, messageId]
    );
    const row = result.rows[0];
    return row
      ? {
          studentMessageId: row.id,
          studentChatId: row.telegram_chat_id,
          kind: row.kind,
          lessonPosition: row.lesson_position
        }
      : null;
  }

  async recordCuratorReply(input: {
    readonly studentMessageId: string;
    readonly curatorChatId: string;
    readonly curatorMessageId: number;
    readonly curatorTelegramUserId: string | null;
    readonly curatorName: string | null;
    readonly mediaKind: CourseMediaKind;
    readonly textExcerpt: string | null;
    readonly repliedAt: Date;
  }): Promise<string | null> {
    const result = await query<{ readonly id: string }>(
      this.pool,
      `insert into public.course_curator_replies (
         id, student_message_id, curator_chat_id, curator_message_id,
         curator_telegram_user_id, curator_name, media_kind, text_excerpt, replied_at
       ) values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (curator_chat_id, curator_message_id) do nothing
       returning id`,
      [
        input.studentMessageId,
        input.curatorChatId,
        input.curatorMessageId,
        input.curatorTelegramUserId,
        input.curatorName === null ? null : input.curatorName.slice(0, 200),
        input.mediaKind,
        excerpt(input.textExcerpt),
        input.repliedAt
      ]
    );
    return result.rows[0]?.id ?? null;
  }

  async markReplyDelivered(input: {
    readonly replyId: string;
    readonly deliveredMessageId: number | null;
    readonly error: string | null;
    readonly at: Date;
  }): Promise<void> {
    await query(
      this.pool,
      `update public.course_curator_replies
       set delivered_message_id = $2,
           delivered_at = case when $2::integer is null then null else $4::timestamptz end,
           delivery_error = $3
       where id = $1`,
      [input.replyId, input.deliveredMessageId, input.error, input.at]
    );
  }
}

export class PostgresCourseReminderRepository implements CourseReminderRepository {
  constructor(private readonly pool: SqlConnectionPool) {}

  async claimDue(
    course: CourseSettings,
    at: Date,
    limit: number
  ): Promise<readonly DueCoursePaymentReminder[]> {
    const result = await query<{
      readonly id: string;
      readonly chat_id: string;
      readonly status: DueCoursePaymentReminder["status"];
      readonly reminder: "first" | "last";
    }>(
      this.pool,
      `select candidate.id, candidate.chat_id, candidate.status, candidate.reminder
       from (
         select
           orders.id,
           orders.created_at,
           identity.external_user_id as chat_id,
           orders.status,
           case
             when not exists (
               select 1 from public.course_payment_reminders sent
               where sent.order_id = orders.id and sent.reminder = 'first'
             ) then 'first'
             else 'last'
           end as reminder,
           (
             orders.created_at <= $2::timestamptz - interval '1 hour'
             and not exists (
               select 1 from public.course_payment_reminders sent
               where sent.order_id = orders.id and sent.reminder = 'first'
             )
           ) as first_due,
           (
             orders.created_at <= $2::timestamptz - interval '12 hours'
             and orders.expires_at <= $2::timestamptz + interval '3 hours'
             and not exists (
               select 1 from public.course_payment_reminders sent
               where sent.order_id = orders.id and sent.reminder = 'last'
             )
           ) as last_due
         from public.orders orders
         join lateral (
           select external_user_id
           from public.messenger_identities
           where user_id = orders.user_id and channel = 'telegram'
           order by last_seen_at desc, id
           limit 1
         ) identity on true
         where orders.event_id = $1
           and orders.source = 'course_bot'
           and orders.status in ('awaiting_offer', 'awaiting_payment', 'payment_processing')
           and orders.expires_at > $2::timestamptz
           and not exists (
             select 1 from public.course_enrollments enrollment
             where enrollment.course_id = $3
               and enrollment.user_id = orders.user_id
               and enrollment.status = 'active'
           )
       ) candidate
       where candidate.first_due or candidate.last_due
       order by candidate.created_at, candidate.id
       limit $4`,
      [course.eventId, at, course.id, limit]
    );
    return result.rows.map((row) => ({
      orderId: row.id,
      chatId: row.chat_id,
      status: row.status,
      reminder: row.reminder
    }));
  }

  async record(
    orderId: string,
    reminder: "first" | "last",
    outcome: "sent" | "failed",
    at: Date
  ): Promise<void> {
    await query(
      this.pool,
      `insert into public.course_payment_reminders (order_id, reminder, outcome, sent_at)
       values ($1, $2, $3, $4)
       on conflict (order_id, reminder) do nothing`,
      [orderId, reminder, outcome, at]
    );
  }
}

export interface RecordChannelMessageInput {
  readonly chatId: string;
  readonly messageId: number;
  readonly chatTitle: string | null;
  readonly mediaKind: CourseMediaKind;
  readonly textExcerpt: string | null;
  readonly durationSeconds: number | null;
  readonly mediaGroupId: string | null;
  readonly postedAt: Date;
  readonly editedAt: Date | null;
}

/** Запоминает пост канала-хранилища: по этому списку потом собирают уроки. */
export async function recordCourseChannelMessage(
  pool: SqlConnectionPool,
  input: RecordChannelMessageInput
): Promise<void> {
  await query(
    pool,
    `insert into public.course_channel_messages (
       chat_id, message_id, chat_title, media_kind, text_excerpt, duration_seconds,
       media_group_id, posted_at, edited_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (chat_id, message_id) do update
     set chat_title = excluded.chat_title,
         media_kind = excluded.media_kind,
         text_excerpt = excluded.text_excerpt,
         duration_seconds = excluded.duration_seconds,
         media_group_id = excluded.media_group_id,
         edited_at = coalesce(excluded.edited_at, public.course_channel_messages.edited_at)`,
    [
      input.chatId,
      input.messageId,
      input.chatTitle === null ? null : input.chatTitle.slice(0, 200),
      input.mediaKind,
      excerpt(input.textExcerpt),
      input.durationSeconds,
      input.mediaGroupId,
      input.postedAt,
      input.editedAt
    ]
  );
}

export function createCoursePersistence(pool: SqlConnectionPool, idGenerator: IdGenerator) {
  return {
    purchaseRepository: new PostgresCoursePurchaseRepository(pool),
    accessRepository: new PostgresCourseAccessRepository(pool, idGenerator),
    deliveryRepository: new PostgresCourseDeliveryRepository(pool),
    inboxRepository: new PostgresCourseInboxRepository(pool),
    reminderRepository: new PostgresCourseReminderRepository(pool)
  } as const;
}

function excerpt(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  return normalized.length > 500 ? `${normalized.slice(0, 499)}…` : normalized;
}

async function query<TRow = never>(
  pool: SqlConnectionPool,
  text: string,
  values: readonly unknown[] = []
): Promise<SqlQueryResult<TRow>> {
  const connection = await pool.connect();
  try {
    return await connection.query<TRow>(text, values);
  } finally {
    connection.release();
  }
}
