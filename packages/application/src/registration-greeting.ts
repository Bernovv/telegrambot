import {
  DEFAULT_GREETING_TEMPLATE,
  RAZBOR_FOLLOW_UP_TEXT,
  renderGreeting,
  type GreetingEventFacts
} from "@ticket-platform/contracts";
import type { ConversationChannel } from "@ticket-platform/domain";
import { nextCallSlot, type CallWindow } from "./call-window.js";
import type { IdGenerator } from "./identity.js";

// Сборка текста общая с панелью — предпросмотр обязан показывать ровно то, что уйдёт.
export {
  DEFAULT_GREETING_TEMPLATE,
  GREETING_PLACEHOLDERS,
  RAZBOR_FOLLOW_UP_TEXT,
  formatEventWhen,
  renderGreeting,
  type RenderedGreeting
} from "@ticket-platform/contracts";

/**
 * Приветствие по заявке с сайта: «получили вашу заявку, ждём».
 *
 * Пишет аккаунт компании — тот же, что отвечает из панели, — в первый мессенджер, где
 * нашёлся человек. Порядок каналов задаёт владелец: сейчас Telegram, затем MAX; WhatsApp
 * добавится в конец списка, когда два первых поработают.
 *
 * Сама служба ничего не отправляет и ни у кого ничего не спрашивает. Номер проверяют
 * процессы аккаунтов (`contact_channel_lookups`), отправляют они же (очередь реплик).
 * Здесь только решение: куда и что писать, или почему не писать вовсе. Поэтому служба
 * живёт в воркере и не зависит от того, подняты ли аккаунты: не поднят Telegram — его
 * проверка не ответит, и после ожидания приветствие уйдёт в MAX.
 *
 * **Первое сообщение незнакомому — самое опасное, что делает аккаунт.** Оно приходит с
 * кнопками «Заблокировать» и «Пожаловаться», а жалобы решают судьбу аккаунта, через
 * который идёт вся переписка с клиентами. Отсюда тихие часы, суточный потолок на канал и
 * отказ писать, если менеджер уже написал сам: второе «здравствуйте» от того же имени
 * выглядит как рассылка.
 */

export type GreetingLookupStatus = "queued" | "found" | "not_found" | "failed";

export interface PendingGreeting {
  readonly registrationId: string;
  readonly contactId: string;
  readonly registeredAt: Date;
  /** Имя из формы, как человек его написал. */
  readonly name: string;
  readonly event: GreetingEventFacts & {
    readonly greetingEnabled: boolean;
    /** Свой текст мероприятия. Пусто — общий. */
    readonly template: string | null;
  };
  /** Ответы проверки по каналам. Канала нет — проверку для него не заводили. */
  readonly lookups: Readonly<Partial<Record<ConversationChannel, GreetingLookupStatus>>>;
  /** Ветка переписки от аккаунта по каналу: она заводится вместе с ответом «найден». */
  readonly conversations: Readonly<Partial<Record<ConversationChannel, string>>>;
  /** После заявки человеку уже писали — менеджер успел раньше автоматики. */
  readonly contactedSinceRegistration: boolean;
}

/**
 * Приветствие, после которого пора написать про разбор.
 *
 * Человек отметил в форме «хочу бесплатный разбор», приветствие уже отправлено, второго
 * сообщения ещё нет. Пишем туда же, куда ушло приветствие: в ту же ветку и тот же мессенджер.
 */
export interface DueFollowUp {
  readonly registrationId: string;
  readonly contactId: string;
  readonly channel: ConversationChannel;
  readonly conversationId: string;
}

export interface RegistrationGreetingRepository {
  /** Заявки, по которым ещё не решили. Самые старые первыми. */
  listPending(input: {
    readonly batchSize: number;
  }): Promise<readonly PendingGreeting[]>;
  /** Сколько приветствий каждый канал отправил с этого момента. */
  countQueuedSince(input: {
    readonly since: Date;
  }): Promise<Readonly<Partial<Record<ConversationChannel, number>>>>;
  /**
   * Реплика в ветку и отметка о решении — одной транзакцией.
   *
   * `false` — решение по заявке уже принято другим проходом, и реплика не легла: второго
   * приветствия человеку быть не должно.
   */
  queueGreeting(input: {
    readonly registrationId: string;
    readonly contactId: string;
    /** От чьего имени касание в карточке: служебная учётная запись регистрации с сайта. */
    readonly actorAdminId: string;
    readonly channel: ConversationChannel;
    readonly conversationId: string;
    readonly messageId: string;
    readonly body: string;
    readonly at: Date;
  }): Promise<boolean>;
  markNoChannel(input: {
    readonly registrationId: string;
    readonly at: Date;
  }): Promise<void>;
  markSkipped(input: {
    readonly registrationId: string;
    readonly reason: string;
    readonly at: Date;
  }): Promise<void>;
  /**
   * Приветствия, решённые после `since`, по которым пора написать про разбор.
   *
   * Только те, где реплика приветствия уже **отправлена** мессенджером, а не просто лежит в
   * очереди: решение владельца — второе сообщение уходит только после приветственного.
   * Очередь аккаунта берёт реплики не строго по порядку (повтор после сбоя встаёт позже
   * свежих), поэтому класть оба сообщения разом нельзя.
   */
  listFollowUpsDue(input: {
    readonly since: Date;
    readonly batchSize: number;
  }): Promise<readonly DueFollowUp[]>;
  /**
   * Реплика про разбор в ветку и отметка о ней — одной транзакцией.
   *
   * `false` — второе сообщение по этой заявке уже положил другой проход.
   */
  queueFollowUp(input: {
    readonly registrationId: string;
    readonly contactId: string;
    readonly actorAdminId: string;
    readonly channel: ConversationChannel;
    readonly conversationId: string;
    readonly messageId: string;
    readonly body: string;
    readonly at: Date;
  }): Promise<boolean>;
}

export interface GreetRegistrationsOptions {
  /** Куда пробуем писать, по порядку. Канала нет в списке — туда не пишем вовсе. */
  readonly channels: readonly ConversationChannel[];
  /**
   * Сколько ждать ответа проверки, прежде чем перейти к следующему каналу.
   *
   * Ответа нет, когда процесс аккаунта лежит или упёрся в суточный потолок проверок. Ждать
   * его вечно значило бы не написать вовсе, а не подождать — значило бы написать в MAX
   * человеку, у которого есть Telegram.
   */
  readonly lookupWaitMs: number;
  /** Заявка старше — писать «получили заявку» уже поздно и странно. */
  readonly maxAgeMs: number;
  /** Потолок приветствий на канал за сутки. Упёрлись — ждём до завтра. */
  readonly dailyLimit: number;
  /** Часы, когда пишем. Ночью сообщение от незнакомого — это повод пожаловаться. */
  readonly window: CallWindow;
  /** Служебная учётная запись регистрации с сайта: она и значится автором касания. */
  readonly systemAdminId: string;
}

export interface GreetRegistrationsResult {
  readonly pending: number;
  readonly queued: number;
  readonly noChannel: number;
  readonly skipped: number;
  readonly waiting: number;
  /** Сколько вторых сообщений — про разбор — легло в очередь за этот проход. */
  readonly followUps: number;
  /** Сейчас тихие часы: никого не разбирали. */
  readonly outsideWindow: boolean;
}

export type GreetingDecision =
  | { readonly kind: "send"; readonly channel: ConversationChannel; readonly conversationId: string }
  | { readonly kind: "wait" }
  | { readonly kind: "no_channel" }
  | { readonly kind: "skip"; readonly reason: string };

const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;

export class GreetRegistrationsBatchService {
  constructor(
    private readonly repository: RegistrationGreetingRepository,
    private readonly ids: IdGenerator,
    private readonly options: GreetRegistrationsOptions
  ) {}

  async execute(input: {
    readonly at: Date;
    readonly batchSize: number;
  }): Promise<GreetRegistrationsResult> {
    // Внутри окна `nextCallSlot` возвращает тот же момент — это и есть «сейчас можно».
    if (nextCallSlot(input.at, this.options.window).getTime() !== input.at.getTime()) {
      return {
        pending: 0,
        queued: 0,
        noChannel: 0,
        skipped: 0,
        waiting: 0,
        followUps: 0,
        outsideWindow: true
      };
    }

    // Сначала вторые сообщения по уже отправленным приветствиям: так между приветствием и
    // сообщением про разбор проходит один проход воркера, а не ожидание целой пачки заявок.
    const followUps = await this.queueFollowUps(input);

    const pending = await this.repository.listPending({ batchSize: input.batchSize });
    if (pending.length === 0) {
      return {
        pending: 0,
        queued: 0,
        noChannel: 0,
        skipped: 0,
        waiting: 0,
        followUps,
        outsideWindow: false
      };
    }

    const sentToday = await this.repository.countQueuedSince({
      since: new Date(input.at.getTime() - DAY_MS)
    });
    // Счётчик живёт и внутри прохода: десять заявок одного утра не должны пролезть под
    // потолок только потому, что база ещё не видела ни одной из них отправленной.
    const sent = new Map<ConversationChannel, number>(
      this.options.channels.map((channel) => [channel, sentToday[channel] ?? 0])
    );
    const full = new Set<ConversationChannel>();

    let queued = 0;
    let noChannel = 0;
    let skipped = 0;
    let waiting = 0;

    for (const greeting of pending) {
      for (const [channel, count] of sent) {
        if (count >= this.options.dailyLimit) {
          full.add(channel);
        }
      }
      const decision = decideGreeting(greeting, input.at, this.options, full);

      if (decision.kind === "wait") {
        waiting += 1;
        continue;
      }
      if (decision.kind === "skip") {
        await this.repository.markSkipped({
          registrationId: greeting.registrationId,
          reason: decision.reason,
          at: input.at
        });
        skipped += 1;
        continue;
      }
      if (decision.kind === "no_channel") {
        await this.repository.markNoChannel({
          registrationId: greeting.registrationId,
          at: input.at
        });
        noChannel += 1;
        continue;
      }

      const rendered = renderGreeting(greeting.event.template ?? DEFAULT_GREETING_TEMPLATE, {
        name: greeting.name,
        event: greeting.event
      });
      if (rendered.kind === "invalid") {
        // Опечатка в тексте мероприятия. Отправить «{мероприяти}» человеку хуже, чем не
        // отправить ничего: причина видна в карточке, и текст поправят.
        await this.repository.markSkipped({
          registrationId: greeting.registrationId,
          reason: rendered.reason,
          at: input.at
        });
        skipped += 1;
        continue;
      }

      const accepted = await this.repository.queueGreeting({
        registrationId: greeting.registrationId,
        contactId: greeting.contactId,
        actorAdminId: this.options.systemAdminId,
        channel: decision.channel,
        conversationId: decision.conversationId,
        messageId: this.ids.newId(),
        body: rendered.body,
        at: input.at
      });
      if (accepted) {
        queued += 1;
        sent.set(decision.channel, (sent.get(decision.channel) ?? 0) + 1);
      }
    }

    return {
      pending: pending.length,
      queued,
      noChannel,
      skipped,
      waiting,
      followUps,
      outsideWindow: false
    };
  }

  /**
   * Сообщение про разбор тем, кто отметил галочку, — после отправленного приветствия.
   *
   * Суточный потолок его не касается: потолок бережёт аккаунт от первых сообщений
   * незнакомым, а это второе сообщение в разговоре, который уже начат.
   */
  private async queueFollowUps(input: {
    readonly at: Date;
    readonly batchSize: number;
  }): Promise<number> {
    const due = await this.repository.listFollowUpsDue({
      since: new Date(input.at.getTime() - this.options.maxAgeMs),
      batchSize: input.batchSize
    });

    let queued = 0;
    for (const followUp of due) {
      const accepted = await this.repository.queueFollowUp({
        registrationId: followUp.registrationId,
        contactId: followUp.contactId,
        actorAdminId: this.options.systemAdminId,
        channel: followUp.channel,
        conversationId: followUp.conversationId,
        messageId: this.ids.newId(),
        body: RAZBOR_FOLLOW_UP_TEXT,
        at: input.at
      });
      if (accepted) {
        queued += 1;
      }
    }

    return queued;
  }
}

/**
 * Куда писать, или почему не писать.
 *
 * Каналы перебираются строго по порядку, и **неотвеченная проверка останавливает перебор**.
 * Иначе человек с Telegram получил бы сообщение в MAX только потому, что MAX ответил на
 * минуту раньше. Ждём до `lookupWaitMs` с момента заявки, потом канал считается
 * недоступным, и перебор идёт дальше.
 */
export function decideGreeting(
  greeting: PendingGreeting,
  at: Date,
  options: Pick<GreetRegistrationsOptions, "channels" | "lookupWaitMs" | "maxAgeMs">,
  fullChannels: ReadonlySet<ConversationChannel> = new Set()
): GreetingDecision {
  if (!greeting.event.greetingEnabled) {
    return { kind: "skip", reason: "Приветствие у этого мероприятия выключено" };
  }
  const age = at.getTime() - greeting.registeredAt.getTime();
  if (age > options.maxAgeMs) {
    return {
      kind: "skip",
      reason: `Заявка пролежала дольше ${Math.round(options.maxAgeMs / HOUR_MS)} ч — писать «получили заявку» поздно`
    };
  }
  if (greeting.event.startsAt.getTime() <= at.getTime()) {
    return { kind: "skip", reason: "Мероприятие уже началось" };
  }
  if (greeting.contactedSinceRegistration) {
    return { kind: "skip", reason: "После заявки человеку уже написали" };
  }

  for (const channel of options.channels) {
    const status = greeting.lookups[channel];
    if (status === "found") {
      const conversationId = greeting.conversations[channel];
      // Нашли, а ветки нет — писать некуда. Так быть не должно, ветка заводится вместе с
      // ответом, но кнопка «написать», ведущая в никуда, хуже соседнего канала.
      if (conversationId === undefined) {
        continue;
      }
      if (fullChannels.has(channel)) {
        // Не переходим к следующему каналу: человек есть здесь, и написать ему стоит здесь
        // же, только завтра. Иначе потолок незаметно переводил бы людей в другой мессенджер.
        return { kind: "wait" };
      }
      return { kind: "send", channel, conversationId };
    }
    if (status === "not_found" || status === "failed") {
      continue;
    }
    // Проверка ещё в очереди или её не заводили вовсе.
    if (age < options.lookupWaitMs) {
      return { kind: "wait" };
    }
  }

  return { kind: "no_channel" };
}
