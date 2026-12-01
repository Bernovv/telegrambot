import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  ConfirmPaymentService,
  ConversationLog,
  DownloadConversationAttachmentsBatchService,
  SendConversationRepliesBatchService,
  DispatchOutboxBatchService,
  DEFAULT_BROADCAST_DELIVERY_OPTIONS,
  ExpireOrdersBatchService,
  GreetRegistrationsBatchService,
  HandleNotificationJobService,
  HmacTicketReferenceGenerator,
  ReconcileTBankPaymentsBatchService,
  ReconcileTBankRefundsBatchService,
  ResumeTelegramScenarioAfterPaymentService,
  ProcessZvonobotCallsBatchService,
  RunAutoTasksBatchService,
  SendEventRemindersBatchService,
  SyncEventCampaignsBatchService,
  AdminOutreachService,
  RecordingNotificationSender,
  type IdGenerator
} from "@ticket-platform/application";
import { loadWorkerConfig } from "@ticket-platform/config";
import type { DomainEventJobV1 } from "@ticket-platform/contracts";
import {
  createAdminOutreachPersistence,
  createAttachmentDownloadPersistence,
  createConversationPersistence,
  createConversationReplyQueue,
  createEventCampaignSyncPersistence,
  createAutoTaskPersistence,
  createZvonobotProcessingPersistence,
  createEventReminderPersistence,
  createRegistrationGreetingPersistence,
  createNotificationDeliveryPersistence,
  createNodePostgresPool,
  createOrderExpiryPersistence,
  createPaymentConfirmationPersistence,
  createScenarioRuntimePersistence,
  createTBankReconciliationPersistence,
  createTBankRefundPersistence,
  PostgresOutboxDispatchRepository,
  PostgresWorkerHeartbeatRepository
} from "@ticket-platform/database";
import { LibPhoneNumberNormalizer } from "@ticket-platform/messenger-core";
import {
  MaxApi,
  MaxNotificationSender,
  createMaxAttachmentSource
} from "@ticket-platform/messenger-max";
import {
  createTelegramAttachmentSource,
  createTelegramNotificationSender
} from "@ticket-platform/messenger-telegram";
import { createLogger } from "@ticket-platform/observability";
import {
  FileSystemAttachmentReader,
  FileSystemAttachmentStorage
} from "./conversation-file-storage.js";
import { TBankPaymentProvider } from "@ticket-platform/payment-tbank";
import { QrTicketPngRenderer } from "@ticket-platform/ticket-rendering";
import { PgBoss } from "pg-boss";
import { v7 as uuidv7 } from "uuid";
import {
  assertPgBossQueuesProvisioned,
  OUTBOX_DISPATCH_QUEUE,
  PgBossOutboxPublisher
} from "./pgboss.js";

export async function bootstrapWorker(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadWorkerConfig(env);
  const logger = createLogger({ service: "worker", environment: config.appEnv });
  const workerId = env.WORKER_ID
    ?? env.RAILWAY_REPLICA_ID
    ?? `${hostname()}-${process.pid}-${randomUUID()}`;
  const startedAt = new Date();
  const abortController = new AbortController();
  const pool = createNodePostgresPool({
    connectionString: config.databaseUrl,
    maxConnections: config.databasePoolMax,
    applicationName: "ticket-platform-worker",
    onIdleClientError(error) {
      logger.error("postgres idle client failed", { errorType: error.name });
    }
  });
  const boss = new PgBoss({
    connectionString: config.databaseUrl,
    schema: config.pgBossSchema,
    max: config.databasePoolMax,
    application_name: "ticket-platform-worker-pgboss",
    migrate: false,
    schedule: false,
    useListenNotify: false
  });
  const heartbeat = new PostgresWorkerHeartbeatRepository(pool);
  const idGenerator: IdGenerator = { newId: uuidv7 };
  const expiryPersistence = createOrderExpiryPersistence(pool);
  const expireOrders = new ExpireOrdersBatchService(
    expiryPersistence.orderExpiryRepository,
    expiryPersistence.outboxWriter,
    expiryPersistence.unitOfWork,
    idGenerator
  );
  const dispatch = new DispatchOutboxBatchService(
    new PostgresOutboxDispatchRepository(pool),
    new PgBossOutboxPublisher(boss)
  );
  const reminderPersistence = createEventReminderPersistence(pool, idGenerator);
  const sendReminders = new SendEventRemindersBatchService(
    reminderPersistence.eventReminderRepository,
    reminderPersistence.outboxWriter,
    reminderPersistence.unitOfWork,
    idGenerator
  );
  // Кампании мероприятий наполняются здесь, а не в панели: участник приходит и с сайта, и
  // оплаченным заказом, и рукой администратора, а обзванивать его надо в любом случае.
  const syncEventCampaigns = new SyncEventCampaignsBatchService(
    createEventCampaignSyncPersistence(pool),
    new AdminOutreachService(
      createAdminOutreachPersistence(pool),
      new LibPhoneNumberNormalizer(config.phoneDefaultCountry),
      idGenerator
    )
  );
  // Автозадачи: следующий шаг ставится сам, когда с человеком что-то произошло. Проход
  // не трогает карточки с открытой задачей — запланированное менеджером главнее.
  const runAutoTasks = new RunAutoTasksBatchService(
    createAutoTaskPersistence(pool),
    idGenerator
  );
  // Звонобот: кто ответил роботу — тот новая заявка. Проход разбирает принятые вебхуки;
  // сам приём живёт в api и до базы доходит одной вставкой.
  const processZvonobotCalls = new ProcessZvonobotCallsBatchService(
    createZvonobotProcessingPersistence(pool).repository,
    idGenerator,
    { systemAdminId: config.zvonobotSystemAdminId }
  );
  // Приветствие по заявке с сайта: куда и что написать. Пишут сами аккаунты — проход только
  // кладёт реплику в их очередь, поэтому живёт здесь и не зависит от того, подняты ли они.
  const greetingsConfig = config.registrationGreetings;
  const greetRegistrations = greetingsConfig.enabled
    ? new GreetRegistrationsBatchService(
      createRegistrationGreetingPersistence(pool).repository,
      idGenerator,
      {
        channels: greetingsConfig.channels,
        lookupWaitMs: greetingsConfig.lookupWaitMs,
        maxAgeMs: greetingsConfig.maxAgeMs,
        dailyLimit: greetingsConfig.dailyLimit,
        window: {
          startHour: greetingsConfig.windowStartHour,
          endHour: greetingsConfig.windowEndHour,
          timeZone: greetingsConfig.windowTimeZone
        },
        systemAdminId: config.siteRegistrationSystemAdminId
      }
    )
    : null;
  const tbankReconciliation = config.tbankReconciliation.enabled
    ? (() => {
        const provider = new TBankPaymentProvider({
          baseUrl: config.tbankReconciliation.apiBaseUrl,
          terminalKey: config.tbankReconciliation.terminalKey,
          password: config.tbankReconciliation.password,
          timeoutMs: config.tbankReconciliation.timeoutMs
        });
        const confirmationPersistence = createPaymentConfirmationPersistence(
          pool,
          idGenerator
        );
        const confirmation = new ConfirmPaymentService(
          confirmationPersistence.paymentConfirmationRepository,
          confirmationPersistence.outboxWriter,
          confirmationPersistence.unitOfWork,
          idGenerator,
          new HmacTicketReferenceGenerator(
            config.tbankReconciliation.ticketTokenSecret
          ),
          confirmationPersistence.referralCommissionRepository
        );
        return {
          payments: new ReconcileTBankPaymentsBatchService(
            createTBankReconciliationPersistence(pool),
            provider,
            confirmation,
            idGenerator
          ),
          refunds: new ReconcileTBankRefundsBatchService(
            createTBankRefundPersistence(pool),
            provider,
            provider,
            idGenerator
          )
        };
      })()
    : undefined;
  let currentJobId: string | null = null;
  let heartbeatInFlight = false;
  let nextOrderExpirySweepAt = 0;
  let nextReminderSweepAt = 0;
  let nextTBankReconciliationSweepAt = 0;
  let nextEventCampaignSyncSweepAt = 0;
  let nextAutoTaskSweepAt = 0;
  let nextZvonobotSweepAt = 0;
  let nextGreetingSweepAt = 0;
  let nextAttachmentSweepAt = 0;
  let nextReplySweepAt = 0;
  let lastOrderExpirySweepAt: string | null = null;
  let lastReminderSweepAt: string | null = null;
  let lastTBankReconciliationSweepAt: string | null = null;
  let lastEventCampaignSyncSweepAt: string | null = null;
  let lastAutoTaskSweepAt: string | null = null;
  let lastZvonobotSweepAt: string | null = null;
  let lastGreetingSweepAt: string | null = null;
  let lastAttachmentSweepAt: string | null = null;
  let lastReplySweepAt: string | null = null;
  // Появляется только вместе с отправителем уведомлений: без него отправлять нечем.
  let sendReplies: SendConversationRepliesBatchService | null = null;
  const orderExpiryWorkload = "order-expiry";
  const reminderWorkload = "event-reminders";
  const tbankReconciliationWorkload = "tbank-reconciliation";
  const eventCampaignSyncWorkload = "event-campaign-sync";
  const autoTaskWorkload = "outreach-auto-tasks";
  const zvonobotWorkload = "zvonobot-calls";
  const greetingWorkload = "registration-greetings";
  const attachmentWorkload = "conversation-attachments";
  const replyWorkload = "conversation-replies";
  // Скачивание вложений. Без папки не поднимается вовсе: проход, которому некуда писать,
  // за сутки довёл бы каждое вложение до потолка попыток — то есть тихо превратил бы
  // «файлы у нас» в «файлов нет», и заметили бы это через год по битым ссылкам.
  const attachmentsConfig = config.conversationAttachments;
  const downloadAttachments = attachmentsConfig.enabled
    ? new DownloadConversationAttachmentsBatchService(
      // Только вложения ботов, обоих каналов: файлы аккаунтов компании забирают их
      // собственные процессы, потому что идентификатор такого файла живёт внутри их сессии.
      createAttachmentDownloadPersistence(pool, {
        transport: "bot",
        channels: ["telegram", "max"]
      }).repository,
      {
        ...(config.telegramNotifications.enabled
          ? {
            telegram: createTelegramAttachmentSource(config.telegramNotifications.botToken, {
              ...(config.telegramNotifications.apiRoot
                ? { apiRoot: config.telegramNotifications.apiRoot }
                : {}),
              timeoutMs: attachmentsConfig.downloadTimeoutMs
            })
          }
          : {}),
        ...(config.max.enabled
          ? { max: createMaxAttachmentSource({ timeoutMs: attachmentsConfig.downloadTimeoutMs }) }
          : {})
      },
      new FileSystemAttachmentStorage(attachmentsConfig.directory),
      {
        maxAttempts: attachmentsConfig.maxAttempts,
        retryDelayMs: attachmentsConfig.retryDelayMs,
        maxBytes: attachmentsConfig.maxBytes
      }
    )
    : null;
  const workloads = [
    OUTBOX_DISPATCH_QUEUE,
    orderExpiryWorkload,
    reminderWorkload,
    eventCampaignSyncWorkload,
    autoTaskWorkload,
    zvonobotWorkload,
    ...(greetRegistrations ? [greetingWorkload] : []),
    ...(config.conversationAttachments.enabled ? [attachmentWorkload] : []),
    ...(config.telegramNotifications.enabled ? [replyWorkload] : []),
    ...(tbankReconciliation ? [tbankReconciliationWorkload] : [])
  ];

  boss.on("error", (error) => {
    logger.error("pg-boss failed", { errorType: error.name });
  });
  boss.on("warning", (warning) => {
    logger.error("pg-boss warning", { warningType: warning.message });
  });

  const stop = () => abortController.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  const recordHeartbeat = async () => {
    if (heartbeatInFlight) {
      return;
    }

    heartbeatInFlight = true;
    try {
      await heartbeat.record({
        workerId,
        serviceName: "worker",
        queues: workloads,
        version: config.appVersion,
        startedAt,
        currentJobId,
        metadata: {
          runtime: "node",
          queueDriver: "pg-boss",
          lastOrderExpirySweepAt,
          lastReminderSweepAt,
          lastTBankReconciliationSweepAt,
          lastEventCampaignSyncSweepAt,
          lastAutoTaskSweepAt,
          lastZvonobotSweepAt,
          lastGreetingSweepAt,
          lastAttachmentSweepAt,
          lastReplySweepAt
        }
      });
    } catch (error) {
      logger.error("worker heartbeat failed", {
        errorType: error instanceof Error ? error.name : "UnknownError"
      });
    } finally {
      heartbeatInFlight = false;
    }
  };
  const heartbeatTimer = setInterval(
    () => void recordHeartbeat(),
    config.workerHeartbeatIntervalMs
  );

  try {
    await pool.ping();
    await boss.start();
    await assertPgBossQueuesProvisioned(boss);
    const notificationConfig = config.telegramNotifications;
    if (notificationConfig.enabled) {
      const notificationPersistence = createNotificationDeliveryPersistence(pool);
      const scenarioPersistence = createScenarioRuntimePersistence(pool, idGenerator);
      const scenarioPaymentContinuation =
        new ResumeTelegramScenarioAfterPaymentService(
          scenarioPersistence.repository,
          scenarioPersistence.unitOfWork,
          scenarioPersistence.outboxWriter,
          idGenerator
        );
      // Переписка. Билеты, напоминания и рассылки уходят отсюда, а не из бота, и до сих
      // пор в ленту не попадали вовсе: в диалоге была видна половина реплик, и как раз
      // без той, ради которой всё затевалось.
      const telegramSender = createTelegramNotificationSender(
        notificationConfig.botToken,
        notificationConfig.apiRoot
      );
      const maxSender = config.max.enabled
        ? new MaxNotificationSender(new MaxApi({
          token: config.max.botToken,
          baseUrl: config.max.apiBaseUrl,
          timeoutMs: config.max.httpTimeoutMs
        }))
        : null;

      const conversationLog = new ConversationLog(
        createConversationPersistence(pool).repository,
        idGenerator,
        (error, context) => {
          logger.error("conversation message not recorded", {
            channel: context.channel,
            direction: context.direction,
            errorType: error instanceof Error ? error.name : "UnknownError",
            errorMessage: error instanceof Error ? error.message : String(error)
          });
        }
      );

      // Ответы менеджеров из панели. Отправитель тот же, что у уведомлений, но **без**
      // обёртки записи: реплика уже лежит в переписке — её туда положила панель, — и
      // вторая запись означала бы, что менеджер видит свой ответ дважды.
      const replySenders = {
        telegram: telegramSender,
        ...(maxSender ? { max: maxSender } : {})
      };
      sendReplies = new SendConversationRepliesBatchService(
        // Каналы перечислены оба независимо от того, включён ли MAX: выключенный канал
        // должен отказать с причиной в первой же попытке, а не оставить ответ в очереди.
        createConversationReplyQueue(pool, {
          transport: "bot",
          channels: ["telegram", "max"]
        }).queue,
        replySenders,
        {
          maxAttempts: config.conversationReplies.maxAttempts,
          retryDelayMs: config.conversationReplies.retryDelayMs,
          pauseBetweenMs: config.conversationReplies.pauseBetweenMs
        },
        undefined,
        // Файл читается с диска в момент отправки. Без папки читать неоткуда, и отправка
        // файла честно станет неудачей с причиной — текст при этом уходит как обычно.
        attachmentsConfig.enabled
          ? new FileSystemAttachmentReader(attachmentsConfig.directory)
          : null
      );

      const notificationHandler = new HandleNotificationJobService(
        notificationPersistence.notificationContexts,
        notificationPersistence.notificationLedger,
        new RecordingNotificationSender(
          telegramSender,
          "telegram",
          conversationLog,
          notificationConfig.adminChatIds
        ),
        new HmacTicketReferenceGenerator(notificationConfig.ticketTokenSecret),
        new QrTicketPngRenderer(),
        idGenerator,
        notificationConfig.adminChatIds,
        scenarioPaymentContinuation,
        notificationPersistence.notificationContexts,
        notificationPersistence.notificationContexts,
        {
          ...DEFAULT_BROADCAST_DELIVERY_OPTIONS,
          messagesPerSecond: notificationConfig.broadcastMessagesPerSecond
        },
        undefined,
        // Отправитель в MAX появляется только вместе с токеном. Без него доставка по
        // заказам MAX падает и уходит в повтор — и это правильно: идентификаторы человека
        // в двух мессенджерах одинаковой формы, и «доставить хоть куда-нибудь» значит
        // отправить чужой билет постороннему.
        maxSender
          ? new RecordingNotificationSender(
            maxSender,
            "max",
            conversationLog,
            notificationConfig.adminChatIds
          )
          : undefined
      );

      await boss.work<DomainEventJobV1>(
        OUTBOX_DISPATCH_QUEUE,
        {
          batchSize: 1,
          localConcurrency: notificationConfig.localConcurrency
        },
        async (jobs) => {
          for (const job of jobs) {
            currentJobId = job.id;
            try {
              const result = await notificationHandler.execute({
                job: job.data,
                workerId,
                handledAt: new Date(),
                leaseSeconds: notificationConfig.leaseSeconds
              });
              if (result.delivered > 0 || result.duplicates > 0 || (result.failed ?? 0) > 0) {
                logger.info("notification domain event handled", {
                  eventType: result.eventType,
                  delivered: result.delivered,
                  duplicates: result.duplicates,
                  ...(result.failed === undefined ? {} : { failed: result.failed })
                });
              }
            } catch (error) {
              logger.error("notification domain event failed", {
                jobId: job.id,
                errorType: error instanceof Error ? error.name : "UnknownError"
              });
              throw error;
            } finally {
              currentJobId = null;
            }
          }
        }
      );
    } else {
      logger.info("telegram notification consumer disabled", {
        queue: OUTBOX_DISPATCH_QUEUE
      });
    }
    await recordHeartbeat();
    logger.info("worker started", {
      version: config.appVersion,
      workerId,
      queues: workloads
    });

    while (!abortController.signal.aborted) {
      currentJobId = OUTBOX_DISPATCH_QUEUE;

      try {
        const result = await dispatch.execute({
          workerId,
          batchSize: config.outboxBatchSize,
          lockLeaseSeconds: config.outboxLockLeaseSeconds,
          retryBaseSeconds: config.outboxRetryBaseSeconds,
          retryMaxSeconds: config.outboxRetryMaxSeconds
        });

        if (result.claimed > 0) {
          logger.info("outbox batch dispatched", {
            claimed: result.claimed,
            published: result.published,
            failed: result.failed
          });
        }
      } catch (error) {
        logger.error("outbox batch failed", {
          errorType: error instanceof Error ? error.name : "UnknownError"
        });
      } finally {
        currentJobId = null;
      }

      if (Date.now() >= nextOrderExpirySweepAt) {
        currentJobId = orderExpiryWorkload;

        try {
          const result = await expireOrders.execute({
            at: new Date(),
            batchSize: config.orderExpiryBatchSize
          });
          lastOrderExpirySweepAt = new Date().toISOString();

          if (result.expired > 0) {
            logger.info("expired order batch processed", {
              expired: result.expired,
              walletReleasedKopecks: result.walletReleasedKopecks
            });
          }
        } catch (error) {
          logger.error("expired order batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextOrderExpirySweepAt = Date.now() + config.orderExpiryPollIntervalMs;
        }
      }

      if (Date.now() >= nextReminderSweepAt) {
        currentJobId = reminderWorkload;

        try {
          const result = await sendReminders.execute({
            at: new Date(),
            batchSize: config.reminderBatchSize
          });
          lastReminderSweepAt = new Date().toISOString();

          if (result.claimed > 0) {
            logger.info("event reminder batch processed", {
              claimed: result.claimed
            });
          }
        } catch (error) {
          logger.error("event reminder batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextReminderSweepAt = Date.now() + config.reminderPollIntervalMs;
        }
      }

      if (Date.now() >= nextEventCampaignSyncSweepAt) {
        currentJobId = eventCampaignSyncWorkload;

        try {
          const result = await syncEventCampaigns.execute({
            at: new Date(),
            batchSize: config.eventCampaignSyncBatchSize
          });
          lastEventCampaignSyncSweepAt = new Date().toISOString();

          if (result.campaigns > 0) {
            logger.info("event campaign sync processed", {
              campaigns: result.campaigns,
              added: result.added,
              failed: result.failed
            });
          }
        } catch (error) {
          logger.error("event campaign sync failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextEventCampaignSyncSweepAt =
            Date.now() + config.eventCampaignSyncPollIntervalMs;
        }
      }

      if (Date.now() >= nextAutoTaskSweepAt) {
        currentJobId = autoTaskWorkload;

        try {
          const result = await runAutoTasks.execute({
            at: new Date(),
            batchSize: config.autoTaskBatchSize
          });
          lastAutoTaskSweepAt = new Date().toISOString();

          if (result.created > 0) {
            logger.info("auto tasks created", {
              candidates: result.candidates,
              created: result.created
            });
          }
        } catch (error) {
          logger.error("auto task batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextAutoTaskSweepAt = Date.now() + config.autoTaskPollIntervalMs;
        }
      }

      if (Date.now() >= nextZvonobotSweepAt) {
        currentJobId = zvonobotWorkload;

        try {
          const result = await processZvonobotCalls.execute({
            at: new Date(),
            batchSize: config.zvonobotBatchSize
          });
          lastZvonobotSweepAt = new Date().toISOString();

          if (result.claimed > 0) {
            logger.info("zvonobot calls processed", {
              claimed: result.claimed,
              leads: result.leads,
              ignored: result.ignored,
              unparsed: result.unparsed
            });
          }
        } catch (error) {
          logger.error("zvonobot batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextZvonobotSweepAt = Date.now() + config.zvonobotPollIntervalMs;
        }
      }

      if (greetRegistrations && Date.now() >= nextGreetingSweepAt) {
        currentJobId = greetingWorkload;

        try {
          const result = await greetRegistrations.execute({
            at: new Date(),
            batchSize: greetingsConfig.batchSize
          });
          lastGreetingSweepAt = new Date().toISOString();

          if (result.queued + result.noChannel + result.skipped + result.followUps > 0) {
            logger.info("registration greetings decided", {
              queued: result.queued,
              noChannel: result.noChannel,
              skipped: result.skipped,
              waiting: result.waiting,
              followUps: result.followUps
            });
          }
        } catch (error) {
          logger.error("registration greeting batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextGreetingSweepAt = Date.now() + greetingsConfig.pollIntervalMs;
        }
      }

      if (sendReplies && Date.now() >= nextReplySweepAt) {
        currentJobId = replyWorkload;

        try {
          const result = await sendReplies.execute({
            at: new Date(),
            batchSize: config.conversationReplies.batchSize
          });
          lastReplySweepAt = new Date().toISOString();

          if (result.claimed > 0) {
            logger.info("conversation replies sent", {
              claimed: result.claimed,
              sent: result.sent,
              retried: result.retried,
              failed: result.failed
            });
          }
        } catch (error) {
          logger.error("conversation reply batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextReplySweepAt = Date.now() + config.conversationReplies.pollIntervalMs;
        }
      }

      if (downloadAttachments && Date.now() >= nextAttachmentSweepAt) {
        currentJobId = attachmentWorkload;

        try {
          const result = await downloadAttachments.execute({
            at: new Date(),
            batchSize: config.conversationAttachments.batchSize
          });
          lastAttachmentSweepAt = new Date().toISOString();

          if (result.claimed > 0) {
            logger.info("conversation attachments downloaded", {
              claimed: result.claimed,
              stored: result.stored,
              retried: result.retried,
              failed: result.failed
            });
          }
        } catch (error) {
          logger.error("conversation attachment batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextAttachmentSweepAt = Date.now() + config.conversationAttachments.pollIntervalMs;
        }
      }

      if (
        tbankReconciliation
        && config.tbankReconciliation.enabled
        && Date.now() >= nextTBankReconciliationSweepAt
      ) {
        currentJobId = tbankReconciliationWorkload;

        try {
          const result = await tbankReconciliation.payments.execute({
            workerId,
            at: new Date(),
            batchSize: config.tbankReconciliation.batchSize,
            leaseSeconds: config.tbankReconciliation.leaseSeconds,
            initialDelaySeconds: config.tbankReconciliation.initialDelaySeconds,
            retryBaseSeconds: config.tbankReconciliation.retryBaseSeconds,
            retryMaxSeconds: config.tbankReconciliation.retryMaxSeconds,
            emptyObservationThreshold:
              config.tbankReconciliation.emptyObservationThreshold
          });
          lastTBankReconciliationSweepAt = new Date().toISOString();

          if (result.claimed > 0) {
            logger.info("T-Bank reconciliation batch processed", {
              claimed: result.claimed,
              confirmed: result.confirmed,
              released: result.released,
              deferred: result.deferred,
              review: result.review
            });
          }
          const refundResult = await tbankReconciliation.refunds.execute({
            workerId,
            at: new Date(),
            batchSize: config.tbankReconciliation.batchSize,
            leaseSeconds: config.tbankReconciliation.leaseSeconds,
            retryBaseSeconds: config.tbankReconciliation.retryBaseSeconds,
            retryMaxSeconds: config.tbankReconciliation.retryMaxSeconds
          });
          if (refundResult.claimed > 0) {
            logger.info("T-Bank refund reconciliation batch processed", {
              claimed: refundResult.claimed,
              completed: refundResult.completed,
              deferred: refundResult.deferred,
              review: refundResult.review
            });
          }
        } catch (error) {
          logger.error("T-Bank reconciliation batch failed", {
            errorType: error instanceof Error ? error.name : "UnknownError"
          });
        } finally {
          currentJobId = null;
          nextTBankReconciliationSweepAt =
            Date.now() + config.tbankReconciliation.pollIntervalMs;
        }
      }

      try {
        await delay(config.outboxPollIntervalMs, undefined, { signal: abortController.signal });
      } catch (error) {
        if (!abortController.signal.aborted) {
          throw error;
        }
      }
    }
  } finally {
    clearInterval(heartbeatTimer);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await recordHeartbeat();
    await boss.stop({ graceful: true, timeout: 30_000 });
    await pool.close();
    logger.info("worker stopped", { version: config.appVersion, workerId });
  }
}

await bootstrapWorker();
