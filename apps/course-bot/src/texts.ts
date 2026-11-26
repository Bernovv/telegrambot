import type {
  CourseInboxTexts,
  CourseLesson,
  CourseLessonTexts,
  CourseReminderTexts,
  CourseSettings,
  StudentMessageContext
} from "@ticket-platform/application";

/**
 * Все слова бота курса в одном месте. Знакомство с курсом и сами уроки сюда не входят: их
 * Гаяна записывает в канал-хранилище, а бот пересылает. Здесь — служебные фразы вокруг.
 *
 * Чего в текстах нет и быть не должно: обещаний исцеления и гарантий дохода. Это закон о
 * рекламе и модерация площадок, где продвигаются посты.
 */

export const BUTTONS = {
  enroll: "🌿 Хочу на курс",
  about: "Подробнее о курсе",
  acceptOffer: "✅ Принимаю условия",
  myLessons: "📚 Мои уроки",
  help: "ℹ️ Помощь",
  sharePhone: "📱 Поделиться номером",
  continuePurchase: "Продолжить оформление"
} as const;

export function formatRub(kopecks: bigint | string): string {
  const value = typeof kopecks === "string" ? BigInt(kopecks) : kopecks;
  const rub = value / 100n;
  const rest = value % 100n;
  const whole = rub.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return rest === 0n ? `${whole} ₽` : `${whole},${rest.toString().padStart(2, "0")} ₽`;
}

export const salesTexts = {
  intro(course: CourseSettings, priceKopecks: bigint | null): string {
    const price = priceKopecks === null ? "" : `\n\nСтоимость участия — ${formatRub(priceKopecks)}.`;
    return `«${course.title}»\n\n`
      + "После оплаты уроки приходят сюда, в этот чат, по одному в день: видео, кружки, "
      + "задания. На каждое задание Гаяна отвечает лично."
      + price;
  },
  salesClosed(): string {
    return "Запись на курс скоро откроется. Загляните сюда чуть позже — кнопка «Хочу на курс» "
      + "заработает.";
  },
  alreadyEnrolled(): string {
    return "Доступ к курсу у вас уже открыт 🌿 Все полученные уроки — в «Мои уроки».";
  },
  phoneRequired(): string {
    return "Чтобы оформить участие, поделитесь, пожалуйста, номером телефона — кнопкой ниже. "
      + "На него придёт чек об оплате.";
  },
  phoneThanks(): string {
    return "Спасибо, номер сохранён.";
  },
  phoneNotYours(): string {
    return "Это не ваш номер. Нажмите кнопку ниже — Telegram отправит ваш собственный.";
  },
  phoneTaken(): string {
    return "Этот номер уже привязан к другому аккаунту Telegram. Напишите сюда пару слов — "
      + "мы разберёмся и поможем оформить участие.";
  },
  phoneInvalid(): string {
    return "Не получилось распознать номер. Отправьте его кнопкой ниже.";
  },
  offer(offerUrl: string, priceKopecks: bigint): string {
    return `Участие в курсе — ${formatRub(priceKopecks)}.\n\n`
      + `Перед оплатой, пожалуйста, прочитайте оферту: ${offerUrl}\n\n`
      + "Нажимая «Принимаю условия», вы соглашаетесь с ней и переходите к оплате.";
  },
  payment(amountKopecks: string): string {
    return `Всё готово. К оплате — ${formatRub(amountKopecks)}.\n\n`
      + "Оплата на защищённой странице Т-Банка. Как только она пройдёт, доступ откроется сам и "
      + "первый урок придёт сюда же.";
  },
  payButton(amountKopecks: string): string {
    return `💳 Оплатить ${formatRub(amountKopecks)}`;
  },
  paymentPending(): string {
    return "Ссылка на оплату готовится. Нажмите кнопку ещё раз через минуту.";
  },
  paymentUnavailable(): string {
    return "Не получилось подготовить оплату. Попробуйте чуть позже — или напишите сюда, мы "
      + "поможем.";
  },
  orderExpired(): string {
    return "Время на оплату этого заказа вышло. Нажмите «Хочу на курс», чтобы оформить заново.";
  },
  accessRevoked(): string {
    return "Оплата за курс возвращена, доступ к урокам закрыт. Если это ошибка — напишите сюда.";
  },
  welcomeBack(): string {
    return "С возвращением 🌿 Уроки — в «Мои уроки», домашку можно прислать сюда в любой момент.";
  },
  help(course: CourseSettings): string {
    const promise = course.homeworkReplyPromise ? ` Гаяна отвечает ${course.homeworkReplyPromise}.` : "";
    return "Как всё устроено:\n\n"
      + "• Уроки приходят сюда по одному в день, днём — ночью бот не пишет.\n"
      + "• Пропустили урок — откройте «Мои уроки», он придёт снова.\n"
      + "• Домашку присылайте ответом сюда: текстом, голосовым, фото, видео или кружком."
      + promise
      + "\n• Вопрос не про задание — тоже пишите сюда.";
  },
  noLessonsYet(): string {
    return "Пока уроков нет — первый придёт сразу после оплаты.";
  },
  lessonsList(): string {
    return "Ваши уроки — нажмите, чтобы получить урок снова:";
  },
  lessonNotOpened(): string {
    return "Этот урок ещё не открыт — он придёт по расписанию.";
  },
  messagesOff(): string {
    return "Спасибо! Сообщение сохранено.";
  }
} as const;

export const lessonTexts: CourseLessonTexts = {
  welcomeAfterPayment(course) {
    return `Оплата прошла ✅ Добро пожаловать на курс «${course.title}»!\n\n`
      + "Уроки будут приходить сюда по одному в день. Начнём прямо сейчас — вот первый.";
  },
  lessonHeader(lesson: CourseLesson) {
    return `Урок ${lesson.position}. ${lesson.title}`;
  },
  homework(lesson: CourseLesson, course: CourseSettings) {
    const promise = course.homeworkReplyPromise
      ? `Гаяна ответит ${course.homeworkReplyPromise}.`
      : "Гаяна ответит лично.";
    return `📝 Задание к уроку ${lesson.position}\n\n${lesson.homeworkPrompt ?? ""}\n\n`
      + "Ответ пришлите сюда — текстом, голосовым, фото, видео или кружком. "
      + promise;
  },
  videoMessagesForbidden() {
    return "В этом уроке есть видеосообщение, но у вас в Telegram закрыт приём голосовых и "
      + "видеосообщений. Откройте их в «Настройки → Конфиденциальность → Голосовые сообщения» и "
      + "получите урок снова через «Мои уроки».";
  }
};

export const inboxTexts: CourseInboxTexts = {
  curatorHeader(input: {
    readonly kind: "homework" | "question";
    readonly enrolled: boolean;
    readonly lesson: StudentMessageContext["lastLesson"];
    readonly displayName: string;
    readonly username: string | null;
  }) {
    const who = input.username ? `${input.displayName} (@${input.username})` : input.displayName;
    const what = input.kind === "homework" && input.lesson
      ? `📝 Домашка к уроку ${input.lesson.position} «${input.lesson.title}»`
      : input.enrolled
        ? "💬 Сообщение ученика"
        : "❓ Вопрос до покупки";
    return `${what}\n${who}\n\nОтветьте реплаем на это сообщение — ответ уйдёт человеку.`;
  },
  studentAcknowledgement(kind, course) {
    if (kind === "homework") {
      return course.homeworkReplyPromise
        ? `Ответ получен 🌿 Гаяна ответит ${course.homeworkReplyPromise}.`
        : "Ответ получен 🌿 Гаяна скоро ответит.";
    }
    return "Сообщение получено, скоро ответим 🌿";
  },
  replyHeader(kind, lessonPosition) {
    return kind === "homework" && lessonPosition !== null
      ? `💌 Ответ на ваше задание к уроку ${lessonPosition}:`
      : "💌 Ответ на ваше сообщение:";
  },
  replyDelivered() {
    return "✓ Отправлено";
  },
  replyNotDelivered(detail: string) {
    return `Не дошло: ${detail}`;
  }
};

export const reminderTexts: CourseReminderTexts = {
  reminder(kind, course) {
    return kind === "first"
      ? `Вы начали записываться на курс «${course.title}», но не завершили оплату. `
        + "Если что-то не получилось — напишите сюда, поможем. Продолжить можно кнопкой ниже."
      : `Напоминаем про курс «${course.title}»: ваше место за вами ещё несколько часов. `
        + "Продолжить можно кнопкой ниже.";
  },
  continueButton() {
    return BUTTONS.continuePurchase;
  }
};

export const curatorNotices = {
  newStudent(name: string, username: string | null, orderNumber: string): string {
    const who = username ? `${name} (@${username})` : name;
    return `🎉 Новый ученик: ${who}\nЗаказ ${orderNumber}. Доступ открыт, первый урок уходит сейчас.`;
  },
  returnedStudent(name: string, username: string | null, orderNumber: string): string {
    const who = username ? `${name} (@${username})` : name;
    return `🔁 Вернулся ученик: ${who}\nЗаказ ${orderNumber}. Уроки продолжатся с того места, где остановились.`;
  },
  doublePayment(name: string, username: string | null, orderNumber: string): string {
    const who = username ? `${name} (@${username})` : name;
    return `⚠️ Повторная оплата: ${who}\nЗаказ ${orderNumber} оплачен, а доступ уже был открыт. `
      + "Если это ошибка — верните оплату в панели.";
  },
  revoked(orderNumber: string): string {
    return `↩️ Возврат по заказу ${orderNumber}: доступ к курсу закрыт.`;
  },
  deliveryProblem(problem: string): string {
    return `⚠️ Урок отправлен не полностью: ${problem}`;
  }
} as const;
