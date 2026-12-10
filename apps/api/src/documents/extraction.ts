import { DocumentFormat } from '@prisma/client';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import {
  MAX_FILE_BYTES,
  MAX_PDF_PAGES,
  MAX_TEXT_CHARACTERS,
} from './ingestion-limits';

const MAX_TEXT_BYTES = MAX_TEXT_CHARACTERS * 4;
const textWorker = resolve(__dirname, '../../workers/text.cjs');

type ExtractionCode =
  | 'INVALID_PDF'
  | 'PDF_PAGE_LIMIT'
  | 'INVALID_TEXT'
  | 'EMPTY_TEXT'
  | 'TEXT_LIMIT'
  | 'TIMEOUT'
  | 'WORKER_FAILURE';

export class ExtractionError extends Error {
  constructor(
    readonly code: ExtractionCode,
    readonly retryable = false,
  ) {
    super(code);
  }
}

function run(
  command: string,
  args: string[],
  input: Uint8Array,
  maxBuffer: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile(
      command,
      args,
      {
        encoding: 'buffer',
        env: { PATH: process.env.PATH, LC_ALL: 'C' },
        killSignal: 'SIGKILL',
        maxBuffer,
        signal,
        windowsHide: true,
      },
      (error, output, stderr) => {
        if (signal.aborted) reject(new ExtractionError('TIMEOUT', true));
        else if (error) reject(Object.assign(error, { stderr }));
        else resolveOutput(output);
      },
    );
    // A rejected document can make the child exit before all input is written.
    child.stdin?.on('error', () => undefined).end(input);
  });
}

async function pdfCommand(
  program: string,
  args: string[],
  bytes: Uint8Array,
  maxBuffer: number,
  signal: AbortSignal,
): Promise<Buffer> {
  try {
    return await run(
      'prlimit',
      ['--as=268435456', '--cpu=60', '--nofile=32', '--', program, ...args],
      bytes,
      maxBuffer,
      signal,
    );
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
      program === 'pdftotext'
    ) {
      throw new ExtractionError('TEXT_LIMIT');
    }
    if ([1, 2, 3, 99].includes(Number(code))) {
      // prlimit also uses status 1 on execution failure. Its stderr is never returned.
      const stderr = (error as { stderr?: Buffer }).stderr;
      if (!stderr?.toString().startsWith('prlimit:'))
        throw new ExtractionError('INVALID_PDF');
    }
    throw new ExtractionError('WORKER_FAILURE', true);
  }
}

export async function extractText(
  format: DocumentFormat,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  let input = bytes;
  if (format === 'PDF') {
    const info = await pdfCommand('pdfinfo', ['-'], input, 32 * 1024, signal);
    const fields = info.toString().split(/\r?\n/);
    // pdfinfo reports the actual page count and writes decoded metadata too.
    const pages = fields.filter((line) => /^Pages:\s+\d+\s*$/.test(line));
    const encrypted = fields.filter((line) => /^Encrypted:\s+/.test(line));
    if (
      pages.length !== 1 ||
      encrypted.length !== 1 ||
      !/^Encrypted:\s+no\s*$/.test(encrypted[0])
    ) {
      throw new ExtractionError('INVALID_PDF');
    }
    const count = Number(pages[0].slice('Pages:'.length).trim());
    if (count < 1) throw new ExtractionError('INVALID_PDF');
    if (count > MAX_PDF_PAGES) throw new ExtractionError('PDF_PAGE_LIMIT');
    input = await pdfCommand(
      'pdftotext',
      ['-f', '1', '-l', String(count), '-enc', 'UTF-8', '-nopgbrk', '-', '-'],
      input,
      MAX_TEXT_BYTES + 8,
      signal,
    );
  }

  try {
    const output = await run(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${textWorker}`,
        '--max-old-space-size=32',
        textWorker,
        String(MAX_TEXT_CHARACTERS),
        String(MAX_FILE_BYTES),
      ],
      input,
      MAX_TEXT_BYTES,
      signal,
    );
    return output.toString('utf8');
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (Number(code) === 2) throw new ExtractionError('INVALID_TEXT');
    if (Number(code) === 3) throw new ExtractionError('EMPTY_TEXT');
    if (Number(code) === 4) throw new ExtractionError('TEXT_LIMIT');
    throw new ExtractionError('WORKER_FAILURE', true);
  }
}
