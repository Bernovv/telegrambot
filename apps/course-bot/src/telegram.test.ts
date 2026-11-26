import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message } from "grammy/types";
import { classifyDescription, mediaKind } from "./telegram.js";
import { formatRub } from "./texts.js";

describe("разбор ошибок Telegram", () => {
  it("отличает заблокированного бота, закрытые кружки и пропавший пост канала", () => {
    assert.equal(classifyDescription(403, "Forbidden: bot was blocked by the user"), "blocked");
    assert.equal(classifyDescription(400, "Bad Request: chat not found"), "blocked");
    assert.equal(classifyDescription(400, "Bad Request: VOICE_MESSAGES_FORBIDDEN"), "video_messages_forbidden");
    assert.equal(classifyDescription(400, "Bad Request: message to copy not found"), "source_missing");
    assert.equal(classifyDescription(429, "Too Many Requests: retry after 5"), "rate_limited");
    assert.equal(classifyDescription(502, "Bad Gateway"), "transient");
    assert.equal(classifyDescription(400, "Bad Request: message is too long"), "rejected");
  });
});

describe("вид сообщения", () => {
  it("кружок, видео, фото, голос и текст", () => {
    const base = { message_id: 1, date: 0, chat: { id: 1, type: "private", first_name: "А" } };
    assert.equal(mediaKind({ ...base, video_note: { duration: 30 } } as unknown as Message), "video_note");
    assert.equal(mediaKind({ ...base, video: { duration: 30 } } as unknown as Message), "video");
    assert.equal(mediaKind({ ...base, photo: [] } as unknown as Message), "photo");
    assert.equal(mediaKind({ ...base, voice: { duration: 3 } } as unknown as Message), "voice");
    assert.equal(
      mediaKind({ ...base, animation: {}, document: {} } as unknown as Message),
      "animation"
    );
    assert.equal(mediaKind({ ...base, text: "привет" } as unknown as Message), "text");
  });
});

describe("formatRub", () => {
  it("рубли с пробелами, копейки — только если есть", () => {
    assert.equal(formatRub(990_000n), "9 900 ₽");
    assert.equal(formatRub("1234550"), "12 345,50 ₽");
  });
});
