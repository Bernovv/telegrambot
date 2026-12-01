import type {
  CreateSiteParticipantInput,
  RecordSiteRegistrationInput,
  SiteRegistrationAttributionInput,
  SiteRegistrationCampaign,
  SiteRegistrationEvent,
  SiteRegistrationRepository
} from "@ticket-platform/application";
import { siteRegistrationWindowStart } from "@ticket-platform/application";
import {
  PARTICIPANT_CONTACT_SOURCE,
  resolveParticipantContact
} from "./participant-contact-link.js";
import { PostgresOutboxWriter } from "./telegram-start-persistence.js";
import {
  PostgresUnitOfWork,
  TransactionSession,
  type SqlConnectionPool
} from "./postgres.js";

interface StandingCampaignRow {
  readonly campaign_id: string;
  readonly stage: string;
  readonly call_window_start: number;
  readonly call_window_end: number;
  readonly call_window_timezone: string;
  readonly rule_id: string | null;
  readonly is_enabled: boolean | null;
  readonly task_text: string | null;
}

interface RegistrationEventRow {
  readonly id: string;
  readonly title: string;
  readonly starts_at: Date | string;
}

/**
 * Куда пишет форма сайта.
 *
 * Встреча выбирается по слагу и времени, а не приходит из запроса: открытая форма, которой
 * можно указать мероприятие, — это форма, через которую в платный пикник запишется кто угодно.
 * Слаг сравнивается с началом строки, поэтому выпуск заводят как `sreda-2026-08-26`, и запись
 * с сайта переезжает на него сама, без правки кода и перезапуска.
 *
 * Черновики тоже годятся: у бесплатной встречи нет ни каталога, ни оферты, и публиковать её
 * незачем. Отбрасываем только завершённые и архивные — они уже история.
 */
export class PostgresSiteRegistrationRepository implements SiteRegistrationRepository {
  constructor(
    private readonly session: TransactionSession,
    private readonly pool: SqlConnectionPool
  ) {}

  async findRegistrationEvent(input: {
    readonly slugPrefix: string;
    readonly now: Date;
    readonly date: string | null;
  }): Promise<SiteRegistrationEvent | null> {
    const connection = await this.pool.connect();
    try {
      // День сравнивается по местному времени мероприятия: «среда, 28 октября» в расписании
      // страницы — это московская среда, а не та, что получится из UTC.
      const result = await connection.query<RegistrationEventRow>(
        `select id, title, starts_at
           from public.events
          where slug like $1::text
            and status not in ('finished', 'archived')
            and starts_at >= $2::timestamptz
            and ($3::date is null or (starts_at at time zone timezone)::date = $3::date)
          order by starts_at
          limit 1`,
        [
          `${input.slugPrefix}%`,
          siteRegistrationWindowStart(input.now),
          input.date
        ]
      );
      const row = result.rows[0];
      return row
        ? { id: row.id, title: row.title, startsAt: new Date(row.starts_at) }
        : null;
    } finally {
      connection.release();
    }
  }

  /**
   * Постоянная воронка направления вместе с её окном обзвона.
   *
   * Стадия — первая колонка воронки: у среды это «Новые заявки». Имя стадии в коде не
   * зашито намеренно — колонки переименовывают из кабинета, и заявка должна попадать туда,
   * куда её кладут сейчас, а не туда, как колонка называлась при написании этой строки.
   */
  async findStandingCampaign(
    slugPrefix: string
  ): Promise<SiteRegistrationCampaign | null> {
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<StandingCampaignRow>(
        `select campaign.id as campaign_id,
                pipeline_column.stage,
                campaign.call_window_start,
                campaign.call_window_end,
                campaign.call_window_timezone,
                rule.id as rule_id,
                rule.is_enabled,
                rule.task_text
           from public.outreach_campaigns campaign
           left join public.outreach_task_rules rule
             on rule.campaign_id = campaign.id
            and rule.trigger_code = 'site_registration'
            and rule.deleted_at is null
           join lateral (
             select stage
               from public.outreach_pipeline_columns
              where campaign_id = campaign.id
              order by position
              limit 1
           ) pipeline_column on true
          where campaign.event_slug_prefix = $1::text
            and campaign.archived_at is null
            and campaign.status <> 'completed'
          limit 1`,
        [slugPrefix]
      );
      const row = result.rows[0];
      return row
        ? {
            campaignId: row.campaign_id,
            stage: row.stage,
            callWindowStart: row.call_window_start,
            callWindowEnd: row.call_window_end,
            callWindowTimezone: row.call_window_timezone,
            taskRule: row.rule_id
              ? {
                  ruleId: row.rule_id,
                  isEnabled: row.is_enabled ?? false,
                  taskText: row.task_text ?? ""
                }
              : null
          }
        : null;
    } finally {
      connection.release();
    }
  }

  async findParticipantByPhone(input: {
    readonly eventId: string;
    readonly phoneE164: string;
  }): Promise<string | null> {
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<{ readonly id: string }>(
        `select id
           from public.event_participants
          where event_id = $1::uuid
            and phone_e164 = $2::text
            and deleted_at is null
          order by created_at
          limit 1`,
        [input.eventId, input.phoneE164]
      );
      return result.rows[0]?.id ?? null;
    } finally {
      connection.release();
    }
  }

  /**
   * Участник, контакт базы и сама заявка — одной транзакцией вместе с событием исходящих.
   * Половина записанного здесь хуже, чем ничего: заявка без участника уводит организатора в
   * список, где человека нет, а участник без заявки теряет согласие на связь.
   */
  async createParticipant(input: CreateSiteParticipantInput): Promise<void> {
    const contactId = await resolveParticipantContact(this.session, {
      contactId: input.contactSeedId,
      displayName: input.name,
      phoneE164: input.phoneE164,
      telegram: null,
      email: null,
      adminId: input.createdByAdminId,
      source: PARTICIPANT_CONTACT_SOURCE
    });

    await this.session.query(
      `insert into public.event_participants (
         id, event_id, outreach_contact_id, display_name, phone_e164,
         source, ticket_title, adults, children, sleeping_places,
         note, amount_kopecks, created_by_admin_id
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
         'site', '', 1, 0, 0,
         $6::text, 0, $7::uuid
       )`,
      [
        input.participantId,
        input.eventId,
        contactId,
        input.name,
        input.phoneE164,
        siteNote(input.page),
        input.createdByAdminId
      ]
    );

    await this.session.query(
      `insert into public.site_registrations (
         id, event_id, participant_id, display_name, phone_e164,
         consent_at, page, status,
         utm_source, utm_medium, utm_campaign, utm_content, utm_term,
         wants_razbor
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
         $6::timestamptz, $7::text, 'registered',
         $8::text, $9::text, $10::text, $11::text, $12::text,
         $13::boolean
       )`,
      [
        input.registrationId,
        input.eventId,
        input.participantId,
        input.name,
        input.phoneE164,
        input.consentAt,
        input.page,
        input.attribution?.utmSource ?? null,
        input.attribution?.utmMedium ?? null,
        input.attribution?.utmCampaign ?? null,
        input.attribution?.utmContent ?? null,
        input.attribution?.utmTerm ?? null,
        input.wantsRazbor
      ]
    );

    // Контакта может не быть: он заводится по опознавателю, а у заявки с сайта его роль
    // играет телефон. Без него класть в воронку нечего.
    if (contactId !== null) {
      await writeAttribution(this.session, contactId, input.attribution);
      await this.awaitGreeting(input, contactId);
    }
    if (input.enrollment && contactId !== null) {
      await this.enroll(contactId, input.enrollment);
    }
  }

  /**
   * Приветствие ставится в ожидание вместе с заявкой, а проверка номера — вперёд очереди.
   *
   * Решает, куда и что писать, воркер: ему нужны ответы мессенджеров, а их ещё нет. Здесь —
   * только обещание, что по этой заявке решение будет принято, даже если воркер сейчас лежит.
   *
   * Проверка поднимается в очереди, потому что человек ждёт сообщения прямо сейчас, а в
   * очереди перед ним могут стоять тысячи номеров из загрузки CSV. Это та же срочность, что у
   * кнопки менеджера, поэтому и отметка та же — «кто попросил», служебная учётная запись
   * регистрации. Прежний отказ мессенджера («не дозвонились») перезапрашивается: он был про
   * нас, а не про человека. Ответ «нет такого» не трогаем — он не протухает за неделю, а
   * лишний вопрос про чужой номер аккаунту дорог.
   *
   * Срок повтора у стоящих в очереди не трогаем: его мог назвать сам мессенджер, и вопрос
   * раньше срока продлевает запрет.
   */
  private async awaitGreeting(
    input: CreateSiteParticipantInput,
    contactId: string
  ): Promise<void> {
    await this.session.query(
      `insert into public.registration_greetings (registration_id, contact_id, event_id)
       values ($1::uuid, $2::uuid, $3::uuid)`,
      [input.registrationId, contactId, input.eventId]
    );
    await this.session.query(
      `update public.contact_channel_lookups
          set requested_by_admin_id = coalesce(requested_by_admin_id, $2::uuid),
              requested_at = case when status = 'failed' then now() else requested_at end,
              status = 'queued',
              attempts = case when status = 'failed' then 0 else attempts end,
              next_attempt_at = case when status = 'failed' then null else next_attempt_at end,
              failure_reason = case when status = 'failed' then null else failure_reason end,
              updated_at = now()
        where contact_id = $1::uuid
          and status in ('queued', 'failed')`,
      [contactId, input.createdByAdminId]
    );
  }

  /**
   * Карточка в воронке направления и звонок по ней.
   *
   * Человек мог быть в воронке и раньше — приходил на прошлую встречу или его завели
   * руками. Тогда карточка остаётся как есть, со своей стадией и историей: заявка не
   * повод отматывать работу к началу. А вот задача нужна в обоих случаях — если открытой
   * нет, звонить по свежей заявке всё равно надо.
   */
  private async enroll(
    contactId: string,
    enrollment: NonNullable<CreateSiteParticipantInput["enrollment"]>
  ): Promise<void> {
    const membership = await this.session.query<{ readonly id: string }>(
      `insert into public.outreach_campaign_contacts (
         id, campaign_id, contact_id, pipeline_stage, current_status
       ) values ($1::uuid, $2::uuid, $3::uuid, $4::text, 'new')
       on conflict (campaign_id, contact_id) do update
          set removed_at = null,
              updated_at = now()
       returning id`,
      [
        enrollment.campaignContactId,
        enrollment.campaignId,
        contactId,
        enrollment.stage
      ]
    );
    const campaignContactId = membership.rows[0]?.id;
    if (!campaignContactId || enrollment.task === null) {
      return;
    }
    await this.session.query(
      `insert into public.outreach_tasks (
         id, contact_id, campaign_contact_id, assigned_admin_id,
         created_by_admin_id, task_type, task_text, due_at, status, created_at,
         auto_rule_id, auto_key
       )
       select $1::uuid, $2::uuid, $3::uuid,
              coalesce(contact.assigned_admin_id, member.assigned_admin_id, $4::uuid),
              $4::uuid, 'call', $5::text, $6::timestamptz, 'open', now(),
              $7::uuid, $8::text
         from public.outreach_campaign_contacts member
         join public.outreach_contacts contact on contact.id = member.contact_id
        where member.id = $3::uuid
          and not exists (
            select 1 from public.outreach_tasks open_task
             where open_task.campaign_contact_id = member.id
               and open_task.status = 'open'
          )
       on conflict do nothing`,
      [
        enrollment.task.taskId,
        contactId,
        campaignContactId,
        enrollment.assignedAdminId,
        enrollment.task.text,
        enrollment.task.dueAt,
        enrollment.task.ruleId,
        // Ключ повтора описывает повод: одна заявка — один звонок. Повторная отправка
        // формы тем же человеком заводит новую заявку и новый ключ, но задача всё равно
        // не встанет, пока открыта прежняя.
        enrollment.task.ruleId ? `registration:${enrollment.task.taskId}` : null
      ]
    );
  }

  /**
   * Заявка без нового участника: повторная или та, которой не нашлось встречи.
   *
   * Раньше здесь записывалась только сама заявка, и человек не попадал никуда: ни в базу,
   * ни в воронку, ни в чью-то задачу. Теперь путь тот же, что у заявки с участником —
   * сначала опознание по телефону, потом карточка в воронке и звонок. Разница только в
   * том, что участника мероприятия не заводим: его либо уже завели, либо заводить не в
   * какой список.
   */
  async recordRegistration(input: RecordSiteRegistrationInput): Promise<void> {
    const contactId = await resolveParticipantContact(this.session, {
      contactId: input.contactSeedId,
      displayName: input.name,
      phoneE164: input.phoneE164,
      telegram: null,
      email: null,
      adminId: input.createdByAdminId,
      source: SITE_REQUEST_CONTACT_SOURCE
    });

    await this.session.query(
      `insert into public.site_registrations (
         id, event_id, participant_id, display_name, phone_e164,
         consent_at, page, status,
         utm_source, utm_medium, utm_campaign, utm_content, utm_term,
         wants_razbor
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
         $6::timestamptz, $7::text, $8::text,
         $9::text, $10::text, $11::text, $12::text, $13::text,
         $14::boolean
       )`,
      [
        input.registrationId,
        input.eventId,
        input.participantId,
        input.name,
        input.phoneE164,
        input.consentAt,
        input.page,
        input.status,
        input.attribution?.utmSource ?? null,
        input.attribution?.utmMedium ?? null,
        input.attribution?.utmCampaign ?? null,
        input.attribution?.utmContent ?? null,
        input.attribution?.utmTerm ?? null,
        input.wantsRazbor
      ]
    );

    if (contactId === null) {
      return;
    }
    await writeAttribution(this.session, contactId, input.attribution);
    if (input.enrollment) {
      await this.enroll(contactId, input.enrollment);
    }
  }
}

export function createSiteRegistrationPersistence(pool: SqlConnectionPool) {
  const session = new TransactionSession();

  return {
    repository: new PostgresSiteRegistrationRepository(session, pool),
    outboxWriter: new PostgresOutboxWriter(session),
    unitOfWork: new PostgresUnitOfWork(pool, session)
  } as const;
}


/**
 * Метка первого касания у карточки человека.
 *
 * `do nothing` при повторе — это и есть «первое касание»: человек, пришедший второй раз по
 * другой рекламе, остаётся за тем источником, который привёл его впервые. Переписывать
 * значило бы отвечать на другой вопрос — «по какой ссылке он пришёл в последний раз», — а
 * в отчёте по рекламе нужен первый.
 *
 * Строка заводится и без единой метки: «пришёл сам, без рекламы» — это ответ, и отличать
 * его от «мы не знаем» полезно.
 */
async function writeAttribution(
  session: TransactionSession,
  contactId: string,
  attribution: SiteRegistrationAttributionInput | null
): Promise<void> {
  if (attribution === null) {
    return;
  }
  await session.query(
    `insert into public.contact_attributions (
       contact_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
       landing_page, referrer_host, first_seen_at
     ) values (
       $1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text,
       $7::text, $8::text, $9::timestamptz
     )
     on conflict (contact_id) do nothing`,
    [
      contactId,
      attribution.utmSource,
      attribution.utmMedium,
      attribution.utmCampaign,
      attribution.utmContent,
      attribution.utmTerm,
      attribution.landingPage,
      attribution.referrerHost,
      attribution.firstSeenAt
    ]
  );
}

/**
 * Откуда человек взялся, когда участника мы не заводили.
 *
 * Отдельная подпись, а не «Участник мероприятия»: он им не стал — либо уже был в списке,
 * либо списка не нашлось. В отборе по источнику это разные вещи.
 */
const SITE_REQUEST_CONTACT_SOURCE = "Заявка с сайта";

/** Примечание участника: откуда он взялся. Видно прямо в списке, без похода в заявки. */
function siteNote(page: string): string {
  return (page === "" ? "Заявка с сайта" : `Заявка с сайта: ${page}`).slice(0, 500);
}
