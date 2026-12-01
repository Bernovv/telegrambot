import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DomainEvent } from "@ticket-platform/domain";
import {
  InvalidSiteRegistrationError,
  RegisterFromSiteService,
  type CreateSiteParticipantInput,
  type RecordSiteRegistrationInput,
  type SiteRegistrationOptions,
  type SiteRegistrationRepository
} from "./site-registration.js";
import type { OutboxWriter, UnitOfWork } from "./identity.js";
import type { PhoneNormalizer } from "./phone.js";

const NOW = new Date("2026-08-20T10:00:00.000Z");
const EVENT = {
  id: "019c0123-4567-789a-bcde-f01234567801",
  title: "Бизнес-Среда, 26 августа",
  startsAt: new Date("2026-08-26T16:00:00.000Z")
};

describe("RegisterFromSiteService", () => {
  it("заявка без встречи всё равно кладётся в воронку со звонком", async () => {
    // Человек оставил телефон и ждёт звонка. Раньше такая заявка не попадала никуда: ни в
    // базу, ни в воронку, ни в чью-то задачу, — и находили её, только зайдя в «Заявки с
    // сайта» и заметив состояние «встреча не нашлась».
    const state = repositoryState({ event: null });
    const service = createService(state.repository, []);

    const result = await service.execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      now: NOW
    });

    assert.equal(result.status, "registered");
    const recorded = state.recorded[0];
    assert.equal(recorded?.status, "unassigned");
    assert.equal(recorded?.enrollment?.campaignId, STANDING_CAMPAIGN.campaignId);
    assert.ok(recorded?.enrollment?.task, "звонок по заявке обязателен");
    assert.ok(recorded?.contactSeedId, "человека надо опознать или завести");
  });

  it("повторная заявка тоже проходит опознание и попадает в воронку", async () => {
    // Второй раз форму отправляют, не увидев окно успеха. Участником он уже числится, а
    // вот в воронке мог и не быть — например, если первую заявку принимали до того, как
    // воронка появилась.
    const state = repositoryState({ existingParticipantId: "participant-1" });
    const service = createService(state.repository, []);

    const result = await service.execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      now: NOW
    });

    assert.equal(result.status, "already_registered");
    assert.equal(state.recorded[0]?.status, "duplicate");
    assert.equal(
      state.recorded[0]?.enrollment?.campaignId,
      STANDING_CAMPAIGN.campaignId
    );
  });

  it("уносит метку рекламы в заявку и в карточку", async () => {
    // Вся реклама ведёт на лендинг, и метка существует только там. Не донеся её сюда,
    // отчёт по источникам не появится вообще: задним числом её взять неоткуда.
    const state = repositoryState();
    const service = createService(state.repository, []);

    await service.execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      page: "sreda",
      attribution: {
        utmSource: " yandex ",
        utmMedium: "cpc",
        utmCampaign: "picnic-poisk",
        firstSeenAt: "2026-08-18T09:00:00.000Z"
      },
      now: NOW
    });

    const created = state.created[0];
    assert.equal(created?.attribution?.utmSource, "yandex");
    assert.equal(created?.attribution?.utmCampaign, "picnic-poisk");
    assert.equal(
      created?.attribution?.firstSeenAt?.toISOString(),
      "2026-08-18T09:00:00.000Z"
    );
    // Незаполненные метки — это не пустые строки: пустой источник в отчёте выглядел бы
    // отдельным каналом с именем «никак».
    assert.equal(created?.attribution?.utmContent, null);
  });

  it("без метки заявка уходит как раньше", async () => {
    const state = repositoryState();
    const service = createService(state.repository, []);

    await service.execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      now: NOW
    });

    assert.equal(state.created[0]?.attribution, null);
  });

  it("галочку «хочу разбор» сохраняет и у новой заявки, и у заявки без встречи", async () => {
    const withEvent = repositoryState();
    await createService(withEvent.repository, []).execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      razbor: true,
      now: NOW
    });
    const withoutEvent = repositoryState({ event: null });
    await createService(withoutEvent.repository, []).execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      razbor: true,
      now: NOW
    });

    assert.equal(withEvent.created[0]?.wantsRazbor, true);
    assert.equal(withoutEvent.recorded[0]?.wantsRazbor, true);
  });

  it("без галочки разбор не отмечает", async () => {
    const state = repositoryState();
    await createService(state.repository, []).execute({
      name: "Мария",
      phone: "8 999 123-45-67",
      consent: true,
      now: NOW
    });

    assert.equal(state.created[0]?.wantsRazbor, false);
  });

  it("заводит участника ближайшей встречи и одно событие для организаторов", async () => {
    const state = repositoryState();
    const appended: DomainEvent[] = [];
    const service = createService(state.repository, appended);

    const result = await service.execute({
      name: "  Мария   Соколова ",
      phone: "8 999 123-45-67",
      consent: true,
      page: "sreda",
      now: NOW
    });

    assert.deepEqual(result, {
      status: "registered",
      eventTitle: EVENT.title,
      startsAt: EVENT.startsAt.toISOString()
    });
    // Лишние пробелы внутри имени — обычное дело при вводе с телефона, и в списке участников
    // они выглядят опечаткой.
    assert.equal(state.created[0]?.name, "Мария Соколова");
    assert.equal(state.created[0]?.phoneE164, "+79991234567");
    assert.equal(state.created[0]?.eventId, EVENT.id);
    assert.equal(state.created[0]?.consentAt.toISOString(), NOW.toISOString());
    assert.equal(appended.length, 1);
    assert.equal(appended[0]?.eventType, "SiteRegistrationSubmitted");
    assert.deepEqual(appended[0]?.payload, {
      registrationId: state.created[0]?.registrationId
    });
  });

  it("кладёт заявку в воронку направления и назначает звонок на окно обзвона", async () => {
    const state = repositoryState();
    const service = createService(state.repository, []);

    // 10:00 UTC — это 13:00 по Москве, окно обзвона уже идёт: звонить надо сейчас.
    await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    const enrollment = state.created[0]?.enrollment;
    assert.equal(enrollment?.campaignId, STANDING_CAMPAIGN.campaignId);
    assert.equal(enrollment?.stage, "new");
    assert.equal(enrollment?.task?.dueAt.toISOString(), NOW.toISOString());
    assert.equal(enrollment?.task?.text, "Позвонить по заявке с сайта");
  });

  it("ночную заявку двигает на начало обзвона следующего дня", async () => {
    const state = repositoryState();
    const service = createService(state.repository, []);

    // 22:30 UTC 20 августа — это половина второго ночи 21-го по Москве.
    await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: new Date("2026-08-20T22:30:00.000Z")
    });

    assert.equal(
      state.created[0]?.enrollment?.task?.dueAt.toISOString(),
      "2026-08-21T09:00:00.000Z"
    );
  });

  it("выключенное правило оставляет карточку без звонка", async () => {
    const state = repositoryState({
      standingCampaign: {
        ...STANDING_CAMPAIGN,
        taskRule: { ...STANDING_CAMPAIGN.taskRule, isEnabled: false }
      }
    });
    const service = createService(state.repository, []);

    await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    // Карточка в воронке остаётся: заявка есть, работать по ней надо. Нет только звонка.
    assert.equal(state.created[0]?.enrollment?.campaignId, STANDING_CAMPAIGN.campaignId);
    assert.equal(state.created[0]?.enrollment?.task, null);
  });

  it("без воронки направления заявку всё равно принимает", async () => {
    const state = repositoryState({ standingCampaign: null });
    const service = createService(state.repository, []);

    const result = await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    assert.equal(result.status, "registered");
    assert.equal(state.created[0]?.enrollment, null);
  });

  it("не заводит человека дважды и не пишет организаторам о повторе", async () => {
    const state = repositoryState({ existingParticipantId: "019c0123-4567-789a-bcde-f01234567802" });
    const appended: DomainEvent[] = [];
    const service = createService(state.repository, appended);

    const result = await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    assert.equal(result.status, "already_registered");
    assert.equal(state.created.length, 0);
    assert.equal(appended.length, 0);
    // Сама заявка сохраняется: по ней видно, что человек приходил на форму снова.
    assert.equal(state.recorded[0]?.status, "duplicate");
    assert.equal(state.recorded[0]?.participantId, "019c0123-4567-789a-bcde-f01234567802");
  });

  it("принимает заявку, даже когда ближайшей встречи в панели нет", async () => {
    const state = repositoryState({ event: null });
    const appended: DomainEvent[] = [];
    const service = createService(state.repository, appended);

    const result = await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    // Для человека это успех: он оставил телефон, и ему позвонят. Разбираться, почему встречи
    // нет, — наша забота, а не его.
    assert.deepEqual(result, {
      status: "registered",
      eventTitle: null,
      startsAt: null
    });
    assert.equal(state.recorded[0]?.status, "unassigned");
    assert.equal(state.recorded[0]?.eventId, null);
    assert.equal(appended.length, 1);
  });

  it("отказывает без согласия, с пустым именем и с непохожим телефоном", async () => {
    const state = repositoryState();
    const service = createService(state.repository, []);
    const valid = { name: "Мария Соколова", phone: "+79991234567", consent: true, now: NOW };

    await assert.rejects(
      service.execute({ ...valid, consent: false }),
      (error: unknown) =>
        error instanceof InvalidSiteRegistrationError && error.code === "consent_required"
    );
    await assert.rejects(
      service.execute({ ...valid, name: " М " }),
      (error: unknown) =>
        error instanceof InvalidSiteRegistrationError && error.code === "invalid_name"
    );
    await assert.rejects(
      service.execute({ ...valid, phone: "12345" }),
      (error: unknown) =>
        error instanceof InvalidSiteRegistrationError && error.code === "invalid_phone"
    );
    assert.equal(state.created.length, 0);
    assert.equal(state.recorded.length, 0);
  });

  it("ищет встречу по заданному началу слага", async () => {
    const state = repositoryState();
    const service = createService(state.repository, []);

    await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    assert.equal(state.lookups[0]?.slugPrefix, "sreda");
    assert.equal(state.lookups[0]?.date, null);
  });

  it("страница с расписанием ищет свою встречу в выбранный день", async () => {
    // Мастер-классы Чурсина идут по средам параллельно с большой встречей. Ближайшая по
    // общему префиксу записала бы человека не туда.
    const state = repositoryState();
    const service = createService(state.repository, [], {
      pagePrefixes: { chursin: "chursin" }
    });

    await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      page: "chursin",
      meeting: "2026-10-28",
      now: NOW
    });

    assert.deepEqual(
      { prefix: state.lookups[0]?.slugPrefix, date: state.lookups[0]?.date },
      { prefix: "chursin", date: "2026-10-28" }
    );
    assert.equal(state.campaignPrefixes[0], "chursin");
  });

  it("незнакомая страница и кривая дата не уводят заявку в чужое мероприятие", async () => {
    const state = repositoryState();
    const service = createService(state.repository, [], {
      pagePrefixes: { chursin: "chursin" }
    });

    await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      page: "picnic",
      meeting: "2026-02-30",
      now: NOW
    });

    assert.deepEqual(
      { prefix: state.lookups[0]?.slugPrefix, date: state.lookups[0]?.date },
      { prefix: "sreda", date: null }
    );
  });

  it("не пишет организаторам, когда это делает приёмник сайта", async () => {
    // Приёмник на сервере сайта пишет в чат сам и сюда только пересылает заявку: второе
    // сообщение о той же заявке было бы эхом.
    const appended: DomainEvent[] = [];
    const state = repositoryState();
    const service = createService(state.repository, appended, { notifyOrganizers: false });

    const result = await service.execute({
      name: "Мария Соколова",
      phone: "+79991234567",
      consent: true,
      now: NOW
    });

    assert.equal(result.status, "registered");
    assert.equal(state.created.length, 1);
    assert.equal(appended.length, 0);
  });
});

function createService(
  repository: SiteRegistrationRepository,
  appended: DomainEvent[],
  extra: Pick<SiteRegistrationOptions, "pagePrefixes" | "notifyOrganizers"> = {}
): RegisterFromSiteService {
  let id = 0;

  return new RegisterFromSiteService(
    repository,
    phoneNormalizer(),
    {
      async append(event) {
        appended.push(event);
      }
    } satisfies OutboxWriter,
    unitOfWork(),
    { newId() { id += 1; return `id-${id}`; } },
    {
      eventSlugPrefix: "sreda",
      systemAdminId: "00000000-0000-4000-8000-000000000001",
      ...extra
    }
  );
}

const STANDING_CAMPAIGN = {
  campaignId: "campaign-1",
  stage: "new",
  callWindowStart: 12,
  callWindowEnd: 19,
  callWindowTimezone: "Europe/Moscow",
  taskRule: {
    ruleId: "rule-1",
    isEnabled: true,
    taskText: "Позвонить по заявке с сайта"
  }
};

function repositoryState(options: {
  readonly event?: typeof EVENT | null;
  readonly existingParticipantId?: string;
  readonly standingCampaign?: typeof STANDING_CAMPAIGN | null;
} = {}) {
  const created: CreateSiteParticipantInput[] = [];
  const recorded: RecordSiteRegistrationInput[] = [];
  const lookups: {
    readonly slugPrefix: string;
    readonly now: Date;
    readonly date: string | null;
  }[] = [];
  const campaignPrefixes: string[] = [];
  const event = options.event === undefined ? EVENT : options.event;

  const repository: SiteRegistrationRepository = {
    async findRegistrationEvent(input) {
      lookups.push(input);
      return event;
    },
    async findStandingCampaign(slugPrefix) {
      campaignPrefixes.push(slugPrefix);
      return options.standingCampaign === undefined
        ? STANDING_CAMPAIGN
        : options.standingCampaign;
    },
    async findParticipantByPhone() {
      return options.existingParticipantId ?? null;
    },
    async createParticipant(input) {
      created.push(input);
    },
    async recordRegistration(input) {
      recorded.push(input);
    }
  };

  return { repository, created, recorded, lookups, campaignPrefixes };
}

/** Тот же разбор, что у боевого нормализатора, но без зависимости на библиотеку. */
function phoneNormalizer(): PhoneNormalizer {
  return {
    normalize(rawPhone) {
      const digits = rawPhone.replace(/\D/g, "");
      const russian = digits.length === 11 && (digits.startsWith("7") || digits.startsWith("8"))
        ? `+7${digits.slice(1)}`
        : null;
      if (!russian) {
        throw new Error("Phone number is invalid");
      }
      return russian;
    }
  };
}

function unitOfWork(): UnitOfWork {
  return {
    transact(work) {
      return work();
    }
  };
}
