import type { IdGenerator } from "@ticket-platform/application";
import {
  PostgresUnitOfWork,
  TransactionSession,
  type SqlConnectionPool
} from "./postgres.js";

/**
 * Курс целиком, как он лежит в JSON-файле: мероприятие для продажи, оферта, уроки.
 *
 * Синхронизация идёт в одной транзакции и без `apply` откатывается: сначала смотрят, что
 * изменится, потом записывают. Ничего не удаляется: урок или сообщение, которого нет в файле,
 * помечается неактивным — на него ссылается журнал отправки.
 */
export interface CourseDefinition {
  readonly code: string;
  readonly eventSlug: string;
  readonly title: string;
  /** Цена при первом заведении. Дальше цена меняется только через `pnpm price:set`. */
  readonly initialPriceKopecks: bigint;
  readonly lessonIntervalHours: number;
  readonly deliveryWindowStartHour: number;
  readonly deliveryWindowEndHour: number;
  readonly timezone: string;
  readonly homeworkReplyPromise: string | null;
  readonly contentChatId: string;
  readonly offer: {
    readonly title: string;
    readonly publicUrl: string;
    readonly sha256: string;
    readonly displayText: string;
  } | null;
  readonly lessons: readonly CourseLessonDefinition[];
}

export interface CourseLessonDefinition {
  readonly position: number;
  readonly title: string;
  readonly homeworkPrompt: string | null;
  readonly items: readonly (
    | { readonly kind: "text"; readonly text: string }
    | {
        readonly kind: "channel_message";
        readonly messageId: number;
        readonly fallbackMessageId: number | null;
      }
  )[];
}

export interface CourseSyncReport {
  readonly applied: boolean;
  readonly changes: readonly string[];
  readonly warnings: readonly string[];
}

class DryRunRollback extends Error {
  constructor(readonly report: CourseSyncReport) {
    super("dry run");
  }
}

const COURSE_PRODUCT_CODE = "course";

export class PostgresCourseSync {
  private readonly session = new TransactionSession();
  private readonly unitOfWork: PostgresUnitOfWork;

  constructor(
    pool: SqlConnectionPool,
    private readonly idGenerator: IdGenerator
  ) {
    this.unitOfWork = new PostgresUnitOfWork(pool, this.session);
  }

  async sync(definition: CourseDefinition, at: Date, apply: boolean): Promise<CourseSyncReport> {
    try {
      return await this.unitOfWork.transact(async () => {
        const changes: string[] = [];
        const warnings: string[] = [];
        await this.session.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `course-sync:${definition.code}`
        ]);

        const eventId = await this.syncEvent(definition, at, changes);
        await this.syncProduct(definition, eventId, at, changes);
        const courseId = await this.syncCourse(definition, eventId, at, changes);
        if (definition.offer) {
          await this.syncOffer(definition, eventId, at, changes);
        } else {
          warnings.push("оферта не указана: пока её нет, бот не продаёт курс");
        }
        await this.syncLessons(definition, courseId, at, changes, warnings);
        await this.resumeWaiting(courseId, at, changes);

        const report = { applied: apply, changes, warnings };
        if (!apply) {
          throw new DryRunRollback(report);
        }
        return report;
      });
    } catch (error) {
      if (error instanceof DryRunRollback) {
        return error.report;
      }
      throw error;
    }
  }

  private async syncEvent(definition: CourseDefinition, at: Date, changes: string[]): Promise<string> {
    const existing = await this.session.query<{
      readonly id: string;
      readonly title: string;
      readonly format: string;
    }>(
      "select id, title, format from public.events where slug = $1 for update",
      [definition.eventSlug]
    );
    const event = existing.rows[0];
    if (!event) {
      const id = this.idGenerator.newId();
      // Курс продаётся сразу и без даты: start — момент заведения, ёмкость с запасом, бронь
      // заказа — сутки, телефон и оферта обязательны, как у билетов.
      await this.session.query(
        `insert into public.events (
           id, slug, title, description, timezone, starts_at, status, capacity,
           reservation_ttl_minutes, phone_required_for_purchase, offer_required,
           published_at, format, is_free, created_at, updated_at
         ) values (
           $1, $2, $3, '', $4, $5, 'published', 100000,
           1440, true, true,
           $5, 'course', false, $5, $5
         )`,
        [id, definition.eventSlug, definition.title, definition.timezone, at]
      );
      changes.push(`мероприятие ${definition.eventSlug} заведено и открыто для продажи`);
      return id;
    }
    if (event.format !== "course") {
      throw new Error(
        `Мероприятие ${definition.eventSlug} уже есть, и это не курс (формат ${event.format}). `
          + "Возьмите другой eventSlug."
      );
    }
    if (event.title !== definition.title) {
      await this.session.query(
        "update public.events set title = $2, updated_at = $3 where id = $1",
        [event.id, definition.title, at]
      );
      changes.push(`название мероприятия: «${event.title}» → «${definition.title}»`);
    }
    return event.id;
  }

  private async syncProduct(
    definition: CourseDefinition,
    eventId: string,
    at: Date,
    changes: string[]
  ): Promise<void> {
    const existing = await this.session.query<{ readonly id: string }>(
      "select id from public.ticket_products where event_id = $1 and code = $2",
      [eventId, COURSE_PRODUCT_CODE]
    );
    if (existing.rows[0]) {
      return;
    }
    const productId = this.idGenerator.newId();
    await this.session.query(
      `insert into public.ticket_products (
         id, event_id, code, product_type, title, currency, inventory_units_per_item,
         maximum_quantity_per_order, is_active, sort_order, created_at, updated_at
       ) values ($1, $2, $3, 'custom', 'Участие в курсе', 'RUB', 1, 1, true, 0, $4, $4)`,
      [productId, eventId, COURSE_PRODUCT_CODE, at]
    );
    await this.session.query(
      `insert into public.pricing_rules (
         id, product_id, currency, minimum_quantity, unit_price_kopecks, priority,
         specificity, explanation, is_active, created_at, updated_at
       ) values ($1, $2, 'RUB', 1, $3, 0, 0, 'Цена курса', true, $4, $4)`,
      [this.idGenerator.newId(), productId, definition.initialPriceKopecks.toString(), at]
    );
    changes.push(
      `тариф «Участие в курсе» заведён, цена ${formatRub(definition.initialPriceKopecks)} `
        + "(дальше меняется через pnpm price:set)"
    );
  }

  private async syncCourse(
    definition: CourseDefinition,
    eventId: string,
    at: Date,
    changes: string[]
  ): Promise<string> {
    const existing = await this.session.query<{
      readonly id: string;
      readonly event_id: string;
      readonly title: string;
      readonly lesson_interval_hours: number;
      readonly delivery_window_start_hour: number;
      readonly delivery_window_end_hour: number;
      readonly timezone: string;
      readonly homework_reply_promise: string | null;
    }>(
      `select id, event_id, title, lesson_interval_hours, delivery_window_start_hour,
              delivery_window_end_hour, timezone, homework_reply_promise
       from public.courses where code = $1 for update`,
      [definition.code]
    );
    const course = existing.rows[0];
    if (!course) {
      const id = this.idGenerator.newId();
      await this.session.query(
        `insert into public.courses (
           id, event_id, code, title, lesson_interval_hours, delivery_window_start_hour,
           delivery_window_end_hour, timezone, homework_reply_promise, created_at, updated_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
        [
          id,
          eventId,
          definition.code,
          definition.title,
          definition.lessonIntervalHours,
          definition.deliveryWindowStartHour,
          definition.deliveryWindowEndHour,
          definition.timezone,
          definition.homeworkReplyPromise,
          at
        ]
      );
      changes.push(`курс ${definition.code} заведён`);
      return id;
    }
    if (course.event_id !== eventId) {
      throw new Error(`Курс ${definition.code} привязан к другому мероприятию`);
    }
    const differs = course.title !== definition.title
      || course.lesson_interval_hours !== definition.lessonIntervalHours
      || course.delivery_window_start_hour !== definition.deliveryWindowStartHour
      || course.delivery_window_end_hour !== definition.deliveryWindowEndHour
      || course.timezone !== definition.timezone
      || course.homework_reply_promise !== definition.homeworkReplyPromise;
    if (differs) {
      await this.session.query(
        `update public.courses
         set title = $2, lesson_interval_hours = $3, delivery_window_start_hour = $4,
             delivery_window_end_hour = $5, timezone = $6, homework_reply_promise = $7,
             updated_at = $8
         where id = $1`,
        [
          course.id,
          definition.title,
          definition.lessonIntervalHours,
          definition.deliveryWindowStartHour,
          definition.deliveryWindowEndHour,
          definition.timezone,
          definition.homeworkReplyPromise,
          at
        ]
      );
      changes.push("настройки курса обновлены (название, интервал, окно отправки, срок ответа)");
    }
    return course.id;
  }

  /**
   * Новая редакция оферты — новая версия со своей контрольной суммой. Старая выключается, но
   * остаётся: на неё ссылаются уже принятые согласия.
   */
  private async syncOffer(
    definition: CourseDefinition,
    eventId: string,
    at: Date,
    changes: string[]
  ): Promise<void> {
    const offer = definition.offer;
    if (!offer) {
      return;
    }
    const active = await this.session.query<{ readonly sha256: string; readonly public_url: string }>(
      `select versions.sha256, versions.public_url
       from public.events events
       join public.offer_versions versions on versions.id = events.active_offer_version_id
       where events.id = $1`,
      [eventId]
    );
    const current = active.rows[0];
    if (current && current.sha256 === offer.sha256 && current.public_url === offer.publicUrl) {
      return;
    }
    if (current && current.public_url === offer.publicUrl) {
      throw new Error(
        "По этому адресу уже опубликована другая редакция оферты. Новая редакция — новый файл "
          + "по новому адресу, иначе принятые согласия перестанут совпадать с документом."
      );
    }

    const documents = await this.session.query<{ readonly id: string }>(
      "select id from public.offer_documents where event_id = $1 order by created_at, id",
      [eventId]
    );
    let documentId = documents.rows[0]?.id;
    if (!documentId) {
      documentId = this.idGenerator.newId();
      await this.session.query(
        `insert into public.offer_documents (
           id, event_id, title, source_type, source_url, status, created_at, updated_at
         ) values ($1, $2, $3, 'upload', $4, 'published', $5, $5)`,
        [documentId, eventId, offer.title, offer.publicUrl, at]
      );
    } else {
      await this.session.query(
        `update public.offer_documents
         set title = $2, source_url = $3, status = 'published', updated_at = $4
         where id = $1`,
        [documentId, offer.title, offer.publicUrl, at]
      );
    }
    const numbers = await this.session.query<{ readonly next: number }>(
      `select coalesce(max(version_number), 0) + 1 as next
       from public.offer_versions where offer_document_id = $1`,
      [documentId]
    );
    const versionNumber = numbers.rows[0]?.next ?? 1;
    await this.session.query(
      "update public.offer_versions set is_active = false where offer_document_id = $1 and is_active",
      [documentId]
    );
    const versionId = this.idGenerator.newId();
    await this.session.query(
      `insert into public.offer_versions (
         id, offer_document_id, version_number, public_url, storage_path, content_type,
         sha256, published_at, is_active, display_text_snapshot, created_at
       ) values ($1, $2, $3, $4, $5, 'application/pdf', $6, $7, true, $8, $7)`,
      [
        versionId,
        documentId,
        versionNumber,
        offer.publicUrl,
        `static:${new URL(offer.publicUrl).pathname}`,
        offer.sha256,
        at,
        offer.displayText
      ]
    );
    await this.session.query(
      `update public.events
       set active_offer_version_id = $2, updated_at = $3, lock_version = lock_version + 1
       where id = $1`,
      [eventId, versionId, at]
    );
    await this.session.query(
      `insert into public.audit_log (
         id, actor_role, action, target_type, target_id, reason, after_masked, created_at
       ) values ($1, 'system', 'course.offer_version_published', 'offer_version', $2,
                 'pnpm course:sync', $3::jsonb, $4)`,
      [
        this.idGenerator.newId(),
        versionId,
        JSON.stringify({
          eventId,
          offerDocumentId: documentId,
          versionNumber,
          publicUrl: offer.publicUrl,
          sha256: offer.sha256
        }),
        at
      ]
    );
    changes.push(`оферта: опубликована версия ${versionNumber} — ${offer.publicUrl}`);
  }

  private async syncLessons(
    definition: CourseDefinition,
    courseId: string,
    at: Date,
    changes: string[],
    warnings: string[]
  ): Promise<void> {
    const existing = await this.session.query<{
      readonly id: string;
      readonly position: number;
      readonly title: string;
      readonly homework_prompt: string | null;
      readonly is_active: boolean;
    }>(
      `select id, position, title, homework_prompt, is_active
       from public.course_lessons where course_id = $1`,
      [courseId]
    );
    const byPosition = new Map(existing.rows.map((row) => [row.position, row]));
    const wanted = new Set(definition.lessons.map((lesson) => lesson.position));

    const seen = await this.session.query<{ readonly message_id: number }>(
      "select message_id from public.course_channel_messages where chat_id = $1",
      [definition.contentChatId]
    );
    const seenMessages = new Set(seen.rows.map((row) => row.message_id));

    for (const lesson of definition.lessons) {
      const row = byPosition.get(lesson.position);
      let lessonId: string;
      if (!row) {
        lessonId = this.idGenerator.newId();
        await this.session.query(
          `insert into public.course_lessons (
             id, course_id, position, title, homework_prompt, is_active, created_at, updated_at
           ) values ($1, $2, $3, $4, $5, true, $6, $6)`,
          [lessonId, courseId, lesson.position, lesson.title, lesson.homeworkPrompt, at]
        );
        changes.push(`урок ${lesson.position} «${lesson.title}» добавлен`);
      } else {
        lessonId = row.id;
        if (
          row.title !== lesson.title
          || row.homework_prompt !== lesson.homeworkPrompt
          || !row.is_active
        ) {
          await this.session.query(
            `update public.course_lessons
             set title = $2, homework_prompt = $3, is_active = true, updated_at = $4
             where id = $1`,
            [lessonId, lesson.title, lesson.homeworkPrompt, at]
          );
          changes.push(`урок ${lesson.position} «${lesson.title}» обновлён`);
        }
      }
      await this.syncItems(definition, lesson, lessonId, at, changes);
      for (const item of lesson.items) {
        if (item.kind !== "channel_message") {
          continue;
        }
        for (const messageId of [item.messageId, item.fallbackMessageId]) {
          if (messageId !== null && !seenMessages.has(messageId)) {
            warnings.push(
              `урок ${lesson.position}: сообщения ${messageId} бот в канале не видел — `
                + "проверьте номер (бот запоминает только посты, вышедшие при нём)"
            );
          }
        }
      }
    }

    for (const row of existing.rows) {
      if (!wanted.has(row.position) && row.is_active) {
        await this.session.query(
          "update public.course_lessons set is_active = false, updated_at = $2 where id = $1",
          [row.id, at]
        );
        changes.push(`урок ${row.position} «${row.title}» снят (в файле его нет)`);
      }
    }
  }

  private async syncItems(
    definition: CourseDefinition,
    lesson: CourseLessonDefinition,
    lessonId: string,
    at: Date,
    changes: string[]
  ): Promise<void> {
    const existing = await this.session.query<{
      readonly id: string;
      readonly position: number;
      readonly kind: string;
      readonly body_text: string | null;
      readonly source_chat_id: string | null;
      readonly source_message_id: number | null;
      readonly fallback_message_id: number | null;
      readonly is_active: boolean;
    }>(
      `select id, position, kind, body_text, source_chat_id, source_message_id,
              fallback_message_id, is_active
       from public.course_lesson_items where lesson_id = $1`,
      [lessonId]
    );
    const byPosition = new Map(existing.rows.map((row) => [row.position, row]));
    let changed = 0;

    for (const [index, item] of lesson.items.entries()) {
      const position = index + 1;
      const wanted = item.kind === "text"
        ? {
            kind: "text",
            body_text: item.text,
            source_chat_id: null,
            source_message_id: null,
            fallback_message_id: null
          }
        : {
            kind: "channel_message",
            body_text: null,
            source_chat_id: definition.contentChatId,
            source_message_id: item.messageId,
            fallback_message_id: item.fallbackMessageId
          };
      const row = byPosition.get(position);
      if (!row) {
        await this.session.query(
          `insert into public.course_lesson_items (
             id, lesson_id, position, kind, body_text, source_chat_id, source_message_id,
             fallback_message_id, is_active, created_at, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $9)`,
          [
            this.idGenerator.newId(),
            lessonId,
            position,
            wanted.kind,
            wanted.body_text,
            wanted.source_chat_id,
            wanted.source_message_id,
            wanted.fallback_message_id,
            at
          ]
        );
        changed += 1;
        continue;
      }
      if (
        row.kind !== wanted.kind
        || row.body_text !== wanted.body_text
        || row.source_chat_id !== wanted.source_chat_id
        || row.source_message_id !== wanted.source_message_id
        || row.fallback_message_id !== wanted.fallback_message_id
        || !row.is_active
      ) {
        await this.session.query(
          `update public.course_lesson_items
           set kind = $2, body_text = $3, source_chat_id = $4, source_message_id = $5,
               fallback_message_id = $6, is_active = true, updated_at = $7
           where id = $1`,
          [
            row.id,
            wanted.kind,
            wanted.body_text,
            wanted.source_chat_id,
            wanted.source_message_id,
            wanted.fallback_message_id,
            at
          ]
        );
        changed += 1;
      }
    }
    for (const row of existing.rows) {
      if (row.position > lesson.items.length && row.is_active) {
        await this.session.query(
          "update public.course_lesson_items set is_active = false, updated_at = $2 where id = $1",
          [row.id, at]
        );
        changed += 1;
      }
    }
    if (changed > 0) {
      changes.push(`урок ${lesson.position}: изменено сообщений — ${changed}`);
    }
  }

  /** Ученики, прошедшие все записанные уроки, ждут; новый урок их будит. */
  private async resumeWaiting(courseId: string, at: Date, changes: string[]): Promise<void> {
    const result = await this.session.query<{ readonly id: string }>(
      `update public.course_enrollments enrollment
       set next_lesson_due_at = $2, completed_at = null, updated_at = $2
       where enrollment.course_id = $1
         and enrollment.status = 'active'
         and enrollment.bot_blocked_at is null
         and enrollment.next_lesson_due_at is null
         and exists (
           select 1 from public.course_lessons lesson
           where lesson.course_id = $1
             and lesson.is_active
             and lesson.position >= enrollment.next_lesson_position
         )
       returning enrollment.id`,
      [courseId, at]
    );
    if (result.rows.length > 0) {
      changes.push(`учеников, которые ждали новых уроков, разбудили: ${result.rows.length}`);
    }
  }
}

export interface CourseChannelMessageRow {
  readonly message_id: number;
  readonly media_kind: string;
  readonly duration_seconds: number | null;
  readonly text_excerpt: string | null;
  readonly posted_at: Date;
}

/** Что бот видел в канале-хранилище — для сборки уроков. */
export async function listCourseChannelMessages(
  pool: SqlConnectionPool,
  chatId: string | null,
  limit: number
): Promise<readonly (CourseChannelMessageRow & { readonly chat_id: string; readonly chat_title: string | null })[]> {
  const connection = await pool.connect();
  try {
    const result = await connection.query<CourseChannelMessageRow & {
      readonly chat_id: string;
      readonly chat_title: string | null;
    }>(
      `select chat_id, chat_title, message_id, media_kind, duration_seconds, text_excerpt, posted_at
       from public.course_channel_messages
       where $1::text is null or chat_id = $1::text
       order by posted_at desc, message_id desc
       limit $2`,
      [chatId, limit]
    );
    return result.rows;
  } finally {
    connection.release();
  }
}

/**
 * Доступ вручную: подарок, оплата переводом, проверка курса на себе. Человек должен хотя бы раз
 * запустить бота — иначе писать ему некуда.
 */
export async function grantCourseAccessManually(
  pool: SqlConnectionPool,
  idGenerator: IdGenerator,
  input: { readonly courseCode: string; readonly telegram: string; readonly at: Date; readonly apply: boolean }
): Promise<{ readonly status: "granted" | "already_active" | "reactivated" | "dry_run"; readonly who: string }> {
  const session = new TransactionSession();
  const unitOfWork = new PostgresUnitOfWork(pool, session);
  const handle = input.telegram.replace(/^@/, "").toLowerCase();
  return unitOfWork.transact(async () => {
    const people = await session.query<{
      readonly user_id: string;
      readonly external_user_id: string;
      readonly username: string | null;
    }>(
      `select user_id, external_user_id, username
       from public.messenger_identities
       where channel = 'telegram'
         and (external_user_id = $1 or username_normalized = $1)
       order by last_seen_at desc
       limit 2`,
      [handle]
    );
    if (people.rows.length === 0) {
      throw new Error(`В Telegram нет ${input.telegram}: пусть сначала запустит бота курса`);
    }
    if (people.rows.length > 1) {
      throw new Error(`${input.telegram} подходит нескольким людям — укажите числовой id`);
    }
    const person = people.rows[0];
    if (!person) {
      throw new Error("unreachable");
    }
    const who = person.username ? `@${person.username}` : person.external_user_id;
    const courses = await session.query<{ readonly id: string }>(
      "select id from public.courses where code = $1",
      [input.courseCode]
    );
    const courseId = courses.rows[0]?.id;
    if (!courseId) {
      throw new Error(`Курса ${input.courseCode} нет — сначала pnpm course:sync`);
    }
    const existing = await session.query<{ readonly id: string; readonly status: string }>(
      "select id, status from public.course_enrollments where course_id = $1 and user_id = $2 for update",
      [courseId, person.user_id]
    );
    const current = existing.rows[0];
    if (current?.status === "active") {
      return { status: "already_active" as const, who };
    }
    if (!input.apply) {
      return { status: "dry_run" as const, who };
    }
    if (current) {
      await session.query(
        `update public.course_enrollments
         set status = 'active', revoked_at = null, revoked_reason = null,
             telegram_chat_id = $2, next_lesson_due_at = $3, bot_blocked_at = null,
             retry_at = null, completed_at = null, updated_at = $3
         where id = $1`,
        [current.id, person.external_user_id, input.at]
      );
      return { status: "reactivated" as const, who };
    }
    await session.query(
      `insert into public.course_enrollments (
         id, course_id, user_id, telegram_chat_id, status, granted_source, granted_at,
         next_lesson_position, next_lesson_due_at, created_at, updated_at
       ) values ($1, $2, $3, $4, 'active', 'manual', $5, 1, $5, $5, $5)`,
      [idGenerator.newId(), courseId, person.user_id, person.external_user_id, input.at]
    );
    return { status: "granted" as const, who };
  });
}

function formatRub(kopecks: bigint): string {
  const rub = kopecks / 100n;
  const rest = kopecks % 100n;
  return rest === 0n ? `${rub} ₽` : `${rub},${rest.toString().padStart(2, "0")} ₽`;
}
