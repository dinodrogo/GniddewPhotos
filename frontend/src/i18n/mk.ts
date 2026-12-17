import type { Messages } from './en';

// Buttons use the short imperative common in Macedonian software; other text addresses guests with "Вие".
export const mk: Messages = {
  defaultTitle: 'Нашата венчавка',
  defaultSubtitle: 'Ви благодариме што славите со нас',
  metaDescription: 'Споделете ги вашите фотографии и видеа од венчавката.',

  intro: 'Споделете ги фотографиите и видеата што ги снимивте денес. Тие одат директно во нашиот албум.',

  configMissing: 'Оваа страница сè уште не е подготвена. Ве молиме, известете ги младенците.',

  codeHeading: 'Внесете го кодот за настанот',
  codeHelp: 'Ќе го најдете на картичката на вашата маса, до QR-кодот.',
  codeLabel: 'Код за настанот',
  codeSubmit: 'Продолжи',
  codeChecking: 'Го проверуваме кодот...',
  codeInvalid: 'Кодот не е точен. Проверете го и обидете се повторно.',
  codeNetworkError: 'Не можевме да се поврземе со серверот. Проверете ја врската и обидете се повторно.',

  nameLabel: 'Вашето име',
  nameOptional: '(по желба)',
  nameHelp: 'За да знаеме на кого да му се заблагодариме за овие спомени.',

  pickButton: 'Избери фотографии и видеа',
  pickMore: 'Додај уште фотографии и видеа',
  dropHint: 'или повлечете ги и пуштете ги тука',
  dropActive: 'Пуштете за да ги додадете',

  keepOpen: 'Ве молиме, оставете ја страницата отворена додека не заврши прикачувањето.',

  summary: (done: number, total: number) => `Прикачени ${done} од ${total}`,
  summaryFailed: (count: number) => `Неуспешни прикачувања: ${count}`,
  summaryRejected: (count: number) => `Фајлови што не можат да се додадат: ${count}`,
  retryAll: 'Повтори ги сите',

  thanksHeading: 'Ви благодариме',
  thanksBody: (count: number) =>
    count === 1
      ? 'Прикачувањето е успешно. Едвај чекаме да го видиме.'
      : `Сите ${count} фотографии и видеа се безбедно кај нас. Едвај чекаме да ги видиме.`,
  thanksAddMore: 'Додај уште',

  status: {
    queued: 'Чека',
    checking: 'Се проверува',
    uploading: (percent: number) => `Се прикачува ${percent}%`,
    done: 'Прикачено',
    failed: 'Неуспешно',
    rejected: 'Не е додадено',
  },
  retry: 'Повтори',
  retryLabel: (fileName: string) => `Повтори го прикачувањето на ${fileName}`,
  progressLabel: (fileName: string) => `Напредок на прикачувањето за ${fileName}`,
  fileListLabel: 'Вашите прикачувања',
  untitledFile: 'Фајл без име',

  reasons: {
    unsupported: 'Овој тип фајл не е поддржан. Изберете фотографија или видео.',
    mismatch: 'Името на фајлот не одговара на неговата содржина.',
    empty: 'Фајлот е празен.',
    tooLarge: (kind: 'image' | 'video', limit: string) =>
      kind === 'image'
        ? `Премногу е голем. Фотографиите може да бидат најмногу ${limit}.`
        : `Премногу е голем. Видеата може да бидат најмногу ${limit}.`,
    unreadable: 'Фајлот не може да се прочита.',
  },
  failures: {
    network: 'Врската беше прекината.',
    server: 'Нешто тргна наопаку кај нас.',
    code: 'Кодот за настанот повеќе не важи.',
  },
};
