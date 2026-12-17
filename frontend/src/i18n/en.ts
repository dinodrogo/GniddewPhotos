import { plural } from './plural';

export const en = {
  defaultTitle: 'Our Wedding',
  defaultSubtitle: 'Thank you for celebrating with us',
  metaDescription: 'Share your photos and videos from the wedding.',

  intro: 'Share the photos and videos you took today. They go straight into our album.',

  configMissing: 'This page is not set up yet. Please let the couple know.',

  codeHeading: 'Enter the event code',
  codeHelp: 'You can find it on the card at your table, next to the QR code.',
  codeLabel: 'Event code',
  codeSubmit: 'Continue',
  codeChecking: 'Checking your code...',
  codeInvalid: 'That code does not match. Please check it and try again.',
  codeNetworkError: 'We could not reach the server. Check your connection and try again.',

  nameLabel: 'Your name',
  nameOptional: '(optional)',
  nameHelp: 'So we know who to thank for these memories.',

  pickButton: 'Choose photos and videos',
  pickMore: 'Add more photos and videos',
  dropHint: 'or drag and drop them here',
  dropActive: 'Drop to add',

  keepOpen: 'Please keep this page open until your uploads finish.',

  summary: (done: number, total: number) => `${done} of ${total} uploaded`,
  summaryFailed: (count: number) =>
    plural('en', count, { one: `${count} upload did not finish`, other: `${count} uploads did not finish` }),
  summaryRejected: (count: number) =>
    plural('en', count, { one: `${count} file could not be added`, other: `${count} files could not be added` }),
  retryAll: 'Retry all',

  thanksHeading: 'Thank you',
  thanksBody: (count: number) =>
    plural('en', count, {
      one: 'Your upload is safely with us. We cannot wait to see it.',
      other: `All ${count} of your photos and videos are safely with us. We cannot wait to see them.`,
    }),
  thanksAddMore: 'Add more',

  status: {
    queued: 'Waiting',
    checking: 'Checking',
    uploading: (percent: number) => `Uploading ${percent}%`,
    done: 'Uploaded',
    failed: 'Upload failed',
    rejected: 'Not added',
  },
  retry: 'Retry',
  retryLabel: (fileName: string) => `Retry ${fileName}`,
  progressLabel: (fileName: string) => `Upload progress for ${fileName}`,
  fileListLabel: 'Your uploads',
  untitledFile: 'Untitled file',

  reasons: {
    unsupported: 'This file type is not supported. Please choose a photo or video.',
    mismatch: 'The file name does not match its contents.',
    empty: 'This file is empty.',
    tooLarge: (kind: 'image' | 'video', limit: string) =>
      kind === 'image' ? `Too large. Photos can be up to ${limit}.` : `Too large. Videos can be up to ${limit}.`,
    unreadable: 'This file could not be read.',
  },
  failures: {
    network: 'The connection was interrupted.',
    server: 'Something went wrong on our side.',
    code: 'The event code is no longer valid.',
  },
};

export type Messages = typeof en;
