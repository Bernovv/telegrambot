// Настройка курса из файла — вместо ручного SQL по боевой базе.
//
//   pnpm course:sync --file courses/gayana.json            — примерка: что изменится
//   pnpm course:sync --file courses/gayana.json --apply    — записать
//   pnpm course:content [--chat -100…] [--limit 50]       — что бот видел в канале-хранилище
//   pnpm course:grant --telegram @username [--apply]       — открыть доступ вручную
//
// Цена в файле — только для первого заведения курса. Дальше она меняется так же, как у
// билетов: TELEGRAM_PURCHASE_EVENT_SLUG=<eventSlug> pnpm price:set --product course --min 1 --rub …
//
// Оферта — PDF, который уже лежит по публичному адресу. Команда считает контрольную сумму
// локального файла и сверяет её с тем, что отдаёт адрес: принятое согласие должно
// соответствовать именно тому документу, который человек мог открыть.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { v7 as uuidv7 } from "uuid";
import { loadAppConfig } from "@ticket-platform/config";
import {
  PostgresCourseSync,
  createNodePostgresPool,
  grantCourseAccessManually,
  listCourseChannelMessages,
  type CourseDefinition,
  type CourseLessonDefinition
} from "@ticket-platform/database";

const argv = process.argv.slice(2);
const command = argv[0] ?? "";
const baseDir = process.env.INIT_CWD ?? process.cwd();
const config = loadAppConfig(process.env);
const pool = createNodePostgresPool({
  connectionString: config.databaseUrl,
  maxConnections: 2,
  applicationName: "ticket-platform-course-sync"
});

try {
  if (command === "sync") {
    await runSync();
  } else if (command === "content") {
    await runContent();
  } else if (command === "grant") {
    await runGrant();
  } else {
    throw new Error("Команды: sync --file <курс>.json [--apply] | content [--chat id] | grant --telegram @ник [--apply]");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await pool.close();
}

async function runSync(): Promise<void> {
  const file = option("file");
  if (!file) {
    throw new Error("Укажите файл курса: --file courses/<курс>.json");
  }
  const path = resolve(baseDir, file);
  const definition = await readDefinition(path);
  const apply = argv.includes("--apply");
  const report = await new PostgresCourseSync(pool, { newId: uuidv7 }).sync(
    definition,
    new Date(),
    apply
  );

  console.log(apply ? "Записано:" : "Примерка, ничего не записано. Изменится:");
  for (const change of report.changes) {
    console.log(`  • ${change}`);
  }
  if (report.changes.length === 0) {
    console.log("  ничего — база уже совпадает с файлом");
  }
  for (const warning of report.warnings) {
    console.log(`  ⚠ ${warning}`);
  }
  if (!apply && report.changes.length > 0) {
    console.log("\nЧтобы записать, повторите с --apply.");
  }
}

async function runContent(): Promise<void> {
  const chat = option("chat") ?? null;
  const limit = Number(option("limit") ?? "50");
  const rows = await listCourseChannelMessages(
    pool,
    chat,
    Number.isSafeInteger(limit) && limit > 0 && limit <= 500 ? limit : 50
  );
  if (rows.length === 0) {
    console.log("Бот ещё ничего не видел в каналах. Добавьте его администратором канала-хранилища и опубликуйте пост.");
    return;
  }
  for (const row of [...rows].reverse()) {
    const duration = row.duration_seconds === null ? "" : ` ${row.duration_seconds} с`;
    const text = row.text_excerpt ? ` — ${row.text_excerpt.slice(0, 80)}` : "";
    console.log(
      `${row.chat_id} (${row.chat_title ?? "без названия"}) #${row.message_id} ${row.media_kind}${duration}${text}`
    );
  }
}

async function runGrant(): Promise<void> {
  const telegram = option("telegram");
  const courseCode = option("course") ?? process.env.COURSE_CODE;
  if (!telegram || !courseCode) {
    throw new Error("Нужны --telegram @ник (или числовой id) и код курса (--course или COURSE_CODE в .env)");
  }
  const apply = argv.includes("--apply");
  const result = await grantCourseAccessManually(pool, { newId: uuidv7 }, {
    courseCode,
    telegram,
    at: new Date(),
    apply
  });
  const messages = {
    granted: `Доступ открыт: ${result.who}. Первый урок уйдёт в течение минуты.`,
    reactivated: `Доступ снова открыт: ${result.who}. Уроки продолжатся с того места, где остановились.`,
    already_active: `У ${result.who} доступ уже открыт — ничего не меняю.`,
    dry_run: `Примерка: откроется доступ для ${result.who}. Повторите с --apply.`
  } as const;
  console.log(messages[result.status]);
}

function option(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  const value = index === -1 ? undefined : argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

async function readDefinition(path: string): Promise<CourseDefinition> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`Не прочитать ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const file = record(raw, "файл курса");
  const code = text(file, "code", 100);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(code)) {
    throw new Error("code — латиница в нижнем регистре через дефис, например gayana-kravchuk");
  }
  const eventSlug = text(file, "eventSlug", 100);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(eventSlug)) {
    throw new Error("eventSlug — латиница в нижнем регистре через дефис");
  }
  const priceRub = file.priceRub;
  if (typeof priceRub !== "number" || !Number.isFinite(priceRub) || priceRub <= 0) {
    throw new Error("priceRub — цена в рублях, больше нуля (заглушка тоже подойдёт)");
  }
  const window = file.deliveryWindow === undefined
    ? { from: 10, to: 21 }
    : record(file.deliveryWindow, "deliveryWindow");
  const contentChatId = text(file, "contentChatId", 30);
  if (!/^-?\d{1,20}$/.test(contentChatId)) {
    throw new Error("contentChatId — числовой id канала-хранилища, например -1001234567890");
  }
  const lessonsRaw = file.lessons;
  if (!Array.isArray(lessonsRaw) || lessonsRaw.length === 0) {
    throw new Error("lessons — список уроков, хотя бы один");
  }
  const lessons = lessonsRaw.map((lesson, index) => readLesson(lesson, index));
  const positions = new Set(lessons.map((lesson) => lesson.position));
  if (positions.size !== lessons.length) {
    throw new Error("У двух уроков одинаковый position");
  }

  return {
    code,
    eventSlug,
    title: text(file, "title", 250),
    initialPriceKopecks: BigInt(Math.round(priceRub * 100)),
    lessonIntervalHours: integer(file.lessonIntervalHours ?? 24, "lessonIntervalHours", 1, 720),
    deliveryWindowStartHour: integer(window.from, "deliveryWindow.from", 0, 23),
    deliveryWindowEndHour: integer(window.to, "deliveryWindow.to", 1, 24),
    timezone: typeof file.timezone === "string" && file.timezone.trim()
      ? file.timezone.trim()
      : "Europe/Moscow",
    homeworkReplyPromise: optionalText(file, "homeworkReplyPromise", 200),
    contentChatId,
    offer: file.offer === undefined || file.offer === null
      ? null
      : await readOffer(record(file.offer, "offer"), dirname(path)),
    lessons
  };
}

function readLesson(raw: unknown, index: number): CourseLessonDefinition {
  const lesson = record(raw, `урок №${index + 1}`);
  const position = integer(lesson.position, `урок №${index + 1}: position`, 0, 1000);
  const itemsRaw = lesson.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) {
    throw new Error(`урок ${position}: items — хотя бы одно сообщение`);
  }
  return {
    position,
    title: text(lesson, "title", 250),
    homeworkPrompt: optionalText(lesson, "homework", 4000),
    items: itemsRaw.map((itemRaw, itemIndex) => {
      const item = record(itemRaw, `урок ${position}, сообщение ${itemIndex + 1}`);
      if (typeof item.text === "string") {
        if (!item.text.trim() || item.text.length > 4000) {
          throw new Error(`урок ${position}, сообщение ${itemIndex + 1}: text от 1 до 4000 знаков`);
        }
        return { kind: "text" as const, text: item.text };
      }
      return {
        kind: "channel_message" as const,
        messageId: integer(item.message, `урок ${position}, сообщение ${itemIndex + 1}: message`, 1, 2_147_483_647),
        fallbackMessageId: item.fallback === undefined || item.fallback === null
          ? null
          : integer(item.fallback, `урок ${position}, сообщение ${itemIndex + 1}: fallback`, 1, 2_147_483_647)
      };
    })
  };
}

async function readOffer(
  offer: Record<string, unknown>,
  dir: string
): Promise<NonNullable<CourseDefinition["offer"]>> {
  const url = text(offer, "url", 250);
  if (!/^https:\/\/[^/]+\/.+\.pdf$/i.test(url)) {
    throw new Error("offer.url — https-адрес PDF-файла");
  }
  const localFile = resolve(dir, text(offer, "file", 500));
  const sha256 = createHash("sha256").update(await readFile(localFile)).digest("hex");

  let published: Buffer;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    published = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(
      `Оферта по адресу ${url} не открывается (${error instanceof Error ? error.message : String(error)}). `
        + "Сначала выложите PDF, потом заводите версию."
    );
  }
  const publishedSha256 = createHash("sha256").update(published).digest("hex");
  if (publishedSha256 !== sha256) {
    throw new Error(
      `По адресу ${url} лежит не тот файл, что ${localFile}: контрольные суммы разные.`
    );
  }
  return {
    title: text(offer, "title", 250),
    publicUrl: url,
    sha256,
    displayText: text(offer, "displayText", 2000)
  };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what} — ожидался объект`);
  }
  return value as Record<string, unknown>;
}

function text(source: Record<string, unknown>, key: string, max: number): string {
  const value = source[key];
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${key} — строка от 1 до ${max} знаков`);
  }
  return value.trim();
}

function optionalText(source: Record<string, unknown>, key: string, max: number): string | null {
  const value = source[key];
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return text(source, key, max);
}

function integer(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${what} — целое число от ${min} до ${max}`);
  }
  return value;
}
