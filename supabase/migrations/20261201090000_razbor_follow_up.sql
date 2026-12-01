-- Галочка «хочу бесплатный разбор» в форме встречи и второе сообщение после приветствия.
--
-- До сих пор отметка жила только в файле приёмника на сервере сайта (bookings.csv) и в
-- сообщении организаторам. Теперь приёмник пересылает её сюда вместе с заявкой, и тем, кто
-- её поставил, после приветствия уходит второе сообщение — про разбор.
--
-- Решение владельца от 01.12.2026: второе сообщение уходит **только после приветственного**.
-- Поэтому оно привязано к строке приветствия, а не к заявке: нет отправленного приветствия —
-- нет и второго сообщения.

alter table public.site_registrations
  add column wants_razbor boolean not null default false;

comment on column public.site_registrations.wants_razbor is
  'Человек отметил в форме «хочу бесплатный разбор». Старые заявки — false: отметку тогда не пересылали.';

alter table public.registration_greetings
  add column follow_up_message_id uuid references public.conversation_messages(id);

alter table public.registration_greetings
  add constraint registration_greetings_follow_up_check check (
    follow_up_message_id is null or status = 'queued'
  );

comment on column public.registration_greetings.follow_up_message_id is
  'Второе сообщение — про разбор. Ставится, когда приветствие уже отправлено и человек отметил разбор.';
