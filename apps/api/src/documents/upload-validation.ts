import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { DocumentFormat } from '@prisma/client';
import { isUtf8 } from 'node:buffer';
import { extname } from 'node:path';
import { MAX_FILE_BYTES } from './ingestion-limits';

const formats = new Map<string, { format: DocumentFormat; mime: string[] }>([
  ['.pdf', { format: 'PDF', mime: ['application/pdf'] }],
  ['.txt', { format: 'TXT', mime: ['text/plain'] }],
  ['.md', { format: 'MARKDOWN', mime: ['text/markdown', 'text/plain'] }],
  ['.markdown', { format: 'MARKDOWN', mime: ['text/markdown', 'text/plain'] }],
]);

export function validateUpload(file: Express.Multer.File | undefined) {
  if (!file?.buffer.length)
    throw new BadRequestException('A nonempty file is required');
  if (file.buffer.length > MAX_FILE_BYTES)
    throw new PayloadTooLargeException('File exceeds 5 MiB');
  const filename = file.originalname;
  if (
    !filename ||
    filename.length > 255 ||
    /[\p{Cc}\p{Cf}/\\]/u.test(filename) ||
    filename !== filename.trim()
  ) {
    throw new BadRequestException('Invalid filename');
  }

  const entry = formats.get(extname(filename).toLowerCase());
  if (
    !entry ||
    (file.mimetype !== 'application/octet-stream' &&
      !entry.mime.includes(file.mimetype))
  ) {
    throw new UnsupportedMediaTypeException(
      'Use a PDF, UTF-8 text, or Markdown file',
    );
  }

  const header = file.buffer.subarray(0, 12).toString('latin1');
  if (entry.format === 'PDF') {
    if (!/^%PDF-(1\.[0-7]|2\.0)[\r\n]/.test(header)) {
      throw new UnsupportedMediaTypeException('Invalid PDF signature');
    }
  } else if (
    header.startsWith('%PDF-') ||
    !isUtf8(file.buffer) ||
    /[^\P{Cc}\n\r\t]/u.test(file.buffer.toString('utf8'))
  ) {
    throw new UnsupportedMediaTypeException(
      'Expected UTF-8 text without binary control characters',
    );
  }
  return { filename, format: entry.format, payload: file.buffer };
}
