-- Онлайн-курс в отдельном Telegram-боте: продажа, уроки по одному в день, домашние задания.
--
-- Курс продаётся как мероприятие формата `course`. Так оплата идёт по той же цепочке, что и
-- билеты: заказ со снимком цены, неизменяемая оферта, попытки оплаты, сверка с Т-Банком,
-- возврат из панели. Своих денежных таблиц у курса нет, и это намеренно.
--
-- Доступ — строка `course_enrollments`, а не билет. Билет после оплаты всё равно выпускается
-- (так устроено подтверждение оплаты), но человеку не отправляется: у курса нет входа, который
-- надо показывать на кассе.
--
-- Видео, кружки и фото лежат не у нас, а в закрытом канале-хранилище. Урок ссылается на
-- сообщения канала, бот рассылает их копиями. Поэтому в базе только номера сообщений.
--
-- Ничего из этого не удаляется: снятый урок помечается неактивным, закрытый доступ — отозванным,
-- журнал отправки и переписка с кураторами только дописываются.

alter table public.events drop constraint if exists events_format_check;
alter table public.events
  add constraint events_format_check check (format in ('city', 'offsite', 'course'));

comment on column public.events.format is
  'Городская встреча, выездное мероприятие с ночёвкой или онлайн-курс в боте. Определяет, какие разделы кабинета показывать и что отправлять после оплаты.';

create table public.courses (
  id uuid primary key,
  event_id uuid not null unique references public.events(id),
  -- Код, по которому курс находят бот и команда синхронизации: `COURSE_CODE` в .env.
  code text not null unique,
  title text not null,
  -- Через сколько часов от оплаты открывается следующий урок. Первый — сразу.
  lesson_interval_hours integer not null default 24,
  -- Плановые уроки уходят только в это окно по местному времени курса.
  delivery_window_start_hour smallint not null default 10,
  delivery_window_end_hour smallint not null default 21,
  timezone text not null default 'Europe/Moscow',
  -- Срок ответа на домашку, который бот называет ученику: «в течение двух дней».
  homework_reply_promise text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint courses_code_check check (
    code = lower(code)
    and code ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    and length(code) between 2 and 100
  ),
  constraint courses_title_check check (length(btrim(title)) between 1 and 250),
  constraint courses_interval_check check (lesson_interval_hours between 1 and 720),
  constraint courses_window_check check (
    delivery_window_start_hour between 0 and 23
    and delivery_window_end_hour between 1 and 24
    and delivery_window_end_hour > delivery_window_start_hour
  ),
  constraint courses_timezone_check check (length(btrim(timezone)) between 1 and 100),
  constraint courses_reply_promise_check check (
    homework_reply_promise is null or length(btrim(homework_reply_promise)) between 1 and 200
  )
);

comment on table public.courses is
  'Онлайн-курс, который продаёт и ведёт отдельный бот. Деньги — через мероприятие event_id.';

-- Урок 0 — знакомство: его видит каждый, кто запустил бота, до оплаты. Уроки с 1 — после.
create table public.course_lessons (
  id uuid primary key,
  course_id uuid not null references public.courses(id),
  position integer not null,
  title text not null,
  -- Есть задание — бот выдаёт его после урока и ждёт ответ.
  homework_prompt text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint course_lessons_position_check check (position between 0 and 1000),
  constraint course_lessons_title_check check (length(btrim(title)) between 1 and 250),
  constraint course_lessons_homework_check check (
    homework_prompt is null or length(btrim(homework_prompt)) between 1 and 4000
  ),
  unique (course_id, position)
);

-- Сообщения урока по порядку. `channel_message` — копия сообщения канала-хранилища: кружок,
-- видео, фото, голос, файл или текстовый пост. `text` — текст от имени бота.
create table public.course_lesson_items (
  id uuid primary key,
  lesson_id uuid not null references public.course_lessons(id),
  position integer not null,
  kind text not null,
  body_text text,
  source_chat_id text,
  source_message_id integer,
  -- То же видео обычным роликом: уходит, если у человека закрыты видеосообщения.
  fallback_message_id integer,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint course_lesson_items_position_check check (position between 1 and 1000),
  constraint course_lesson_items_kind_check check (kind in ('text', 'channel_message')),
  constraint course_lesson_items_shape_check check (
    (
      kind = 'text'
      and body_text is not null
      and length(btrim(body_text)) between 1 and 4000
      and source_chat_id is null
      and source_message_id is null
      and fallback_message_id is null
    )
    or (
      kind = 'channel_message'
      and body_text is null
      and source_chat_id ~ '^-?[0-9]{1,20}$'
      and source_message_id > 0
      and (fallback_message_id is null or fallback_message_id > 0)
    )
  ),
  unique (lesson_id, position)
);

-- Всё, что бот увидел в канале-хранилище. По этому списку собирают уроки: какой номер у
-- кружка, сколько он длится, что написано в подписи.
create table public.course_channel_messages (
  chat_id text not null,
  message_id integer not null,
  chat_title text,
  media_kind text not null,
  text_excerpt text,
  duration_seconds integer,
  media_group_id text,
  posted_at timestamptz not null,
  edited_at timestamptz,
  recorded_at timestamptz not null default now(),
  primary key (chat_id, message_id),
  constraint course_channel_messages_chat_check check (chat_id ~ '^-?[0-9]{1,20}$'),
  constraint course_channel_messages_kind_check check (
    media_kind in (
      'video_note', 'video', 'photo', 'voice', 'audio', 'document', 'animation', 'text', 'other'
    )
  ),
  constraint course_channel_messages_excerpt_check check (
    text_excerpt is null or length(text_excerpt) <= 500
  )
);

create table public.course_enrollments (
  id uuid primary key,
  course_id uuid not null references public.courses(id),
  user_id uuid not null references public.users(id),
  -- Заказ, которым оплачен доступ. Пусто — доступ выдан вручную.
  order_id uuid unique references public.orders(id),
  telegram_chat_id text not null,
  status text not null default 'active',
  granted_source text not null,
  granted_at timestamptz not null,
  revoked_at timestamptz,
  revoked_reason text,
  -- Какой урок следующий и когда он должен уйти. Пусто в сроке — уроки кончились.
  next_lesson_position integer not null default 1,
  next_lesson_due_at timestamptz,
  -- Повтор после сбоя отправки: до этого времени уроки ученику не шлём.
  delivery_attempts integer not null default 0,
  retry_at timestamptz,
  last_error text,
  bot_blocked_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint course_enrollments_status_check check (status in ('active', 'revoked')),
  constraint course_enrollments_source_check check (granted_source in ('payment', 'manual')),
  constraint course_enrollments_payment_check check (
    granted_source <> 'payment' or order_id is not null
  ),
  constraint course_enrollments_revoked_check check (
    (status = 'revoked' and revoked_at is not null)
    or (status = 'active' and revoked_at is null)
  ),
  constraint course_enrollments_chat_check check (telegram_chat_id ~ '^-?[0-9]{1,20}$'),
  constraint course_enrollments_position_check check (next_lesson_position between 1 and 1001),
  constraint course_enrollments_attempts_check check (delivery_attempts between 0 and 1000),
  constraint course_enrollments_error_check check (
    last_error is null or length(last_error) <= 500
  ),
  unique (course_id, user_id)
);

create index course_enrollments_due_idx
  on public.course_enrollments (next_lesson_due_at)
  where status = 'active' and bot_blocked_at is null and next_lesson_due_at is not null;

comment on table public.course_enrollments is
  'Доступ к курсу: кто, по какому заказу, какой урок следующий и когда.';

-- Каждый оплаченный заказ курса разбирается один раз: выдан доступ или он уже был.
create table public.course_order_grants (
  order_id uuid primary key references public.orders(id),
  course_id uuid not null references public.courses(id),
  enrollment_id uuid not null references public.course_enrollments(id),
  outcome text not null,
  processed_at timestamptz not null,
  constraint course_order_grants_outcome_check check (
    outcome in ('granted', 'reactivated', 'already_enrolled')
  )
);

-- Журнал отправки уроков. Одна строка — одно сообщение одному ученику; ключ не даёт отправить
-- его второй раз после перезапуска бота.
create table public.course_deliveries (
  id uuid primary key,
  enrollment_id uuid not null references public.course_enrollments(id),
  lesson_id uuid not null references public.course_lessons(id),
  item_id uuid references public.course_lesson_items(id),
  delivery_key text not null,
  outcome text not null,
  telegram_message_id integer,
  detail text,
  sent_at timestamptz not null,
  constraint course_deliveries_key_check check (length(delivery_key) between 1 and 200),
  constraint course_deliveries_outcome_check check (outcome in ('sent', 'fallback', 'skipped')),
  constraint course_deliveries_detail_check check (detail is null or length(detail) <= 500),
  unique (enrollment_id, delivery_key)
);

-- Всё, что человек написал боту сам: домашки учеников и вопросы до покупки. Каждое сообщение
-- копируется в группу кураторов; номера копий нужны, чтобы ответ куратора нашёл адресата.
create table public.course_student_messages (
  id uuid primary key,
  course_id uuid not null references public.courses(id),
  user_id uuid not null references public.users(id),
  enrollment_id uuid references public.course_enrollments(id),
  lesson_id uuid references public.course_lessons(id),
  kind text not null,
  telegram_chat_id text not null,
  telegram_message_id integer not null,
  media_kind text not null,
  text_excerpt text,
  curator_chat_id text,
  curator_header_message_id integer,
  curator_copy_message_id integer,
  forwarded_at timestamptz,
  forward_error text,
  received_at timestamptz not null,
  constraint course_student_messages_kind_check check (kind in ('homework', 'question')),
  constraint course_student_messages_media_check check (
    media_kind in (
      'video_note', 'video', 'photo', 'voice', 'audio', 'document', 'animation', 'text', 'other'
    )
  ),
  constraint course_student_messages_excerpt_check check (
    text_excerpt is null or length(text_excerpt) <= 500
  ),
  constraint course_student_messages_error_check check (
    forward_error is null or length(forward_error) <= 500
  ),
  unique (course_id, telegram_chat_id, telegram_message_id)
);

create index course_student_messages_header_idx
  on public.course_student_messages (curator_chat_id, curator_header_message_id);
create index course_student_messages_copy_idx
  on public.course_student_messages (curator_chat_id, curator_copy_message_id);
create index course_student_messages_lesson_idx
  on public.course_student_messages (enrollment_id, lesson_id)
  where kind = 'homework';

-- Ответы кураторов: реплай в группе, который бот переслал ученику.
create table public.course_curator_replies (
  id uuid primary key,
  student_message_id uuid not null references public.course_student_messages(id),
  curator_chat_id text not null,
  curator_message_id integer not null,
  curator_telegram_user_id text,
  curator_name text,
  media_kind text not null,
  text_excerpt text,
  replied_at timestamptz not null,
  delivered_message_id integer,
  delivered_at timestamptz,
  delivery_error text,
  constraint course_curator_replies_media_check check (
    media_kind in (
      'video_note', 'video', 'photo', 'voice', 'audio', 'document', 'animation', 'text', 'other'
    )
  ),
  constraint course_curator_replies_excerpt_check check (
    text_excerpt is null or length(text_excerpt) <= 500
  ),
  constraint course_curator_replies_error_check check (
    delivery_error is null or length(delivery_error) <= 500
  ),
  unique (curator_chat_id, curator_message_id)
);

-- Напоминания тем, кто дошёл до оплаты и не заплатил. Одно напоминание каждого вида на заказ.
create table public.course_payment_reminders (
  order_id uuid not null references public.orders(id),
  reminder text not null,
  outcome text not null,
  sent_at timestamptz not null,
  primary key (order_id, reminder),
  constraint course_payment_reminders_reminder_check check (reminder in ('first', 'last')),
  constraint course_payment_reminders_outcome_check check (outcome in ('sent', 'failed'))
);
