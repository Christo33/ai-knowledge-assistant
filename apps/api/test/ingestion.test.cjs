const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chunkText } = require('../dist/documents/chunking');
const { extractText } = require('../dist/documents/extraction');

const { pdfWithPages } = require('./pdf-fixture.cjs');

test('normalizes UTF-8 text and Markdown with an isolated worker', async () => {
  const signal = AbortSignal.timeout(4000);
  assert.equal(
    await extractText('TXT', Buffer.from('\ufefffirst\r\nsecond\r\n'), signal),
    'first\nsecond',
  );
  assert.equal(
    await extractText('MARKDOWN', Buffer.from('# Heading\n\n* item'), signal),
    '# Heading\n\n* item',
  );
  await assert.rejects(extractText('TXT', Buffer.from(' '.repeat(4)), signal), {
    code: 'EMPTY_TEXT',
  });
  await assert.rejects(extractText('TXT', Buffer.from([0xff]), signal), {
    code: 'INVALID_TEXT',
  });
  await assert.rejects(
    extractText('TXT', Buffer.from('a'.repeat(250001)), signal),
    { code: 'TEXT_LIMIT' },
  );
  await assert.rejects(
    extractText('TXT', Buffer.from('text'), AbortSignal.abort()),
    { code: 'TIMEOUT' },
  );
});

test('extracts PDF text and rejects malformed or oversized page counts', async () => {
  const signal = AbortSignal.timeout(6000);
  assert.equal(
    await extractText('PDF', pdfWithPages(1), signal),
    'P04 PDF fixture',
  );
  await assert.rejects(extractText('PDF', pdfWithPages(101), signal), {
    code: 'PDF_PAGE_LIMIT',
  });
  await assert.rejects(
    extractText('PDF', Buffer.from('%PDF-1.4\ninvalid'), signal),
    { code: 'INVALID_PDF' },
  );
});

test('deterministic Unicode chunk positions use 1200 characters and 200 overlap', () => {
  const sample = 'A'.repeat(1000) + '🧪'.repeat(200) + 'B'.repeat(1010);
  const chunks = chunkText(sample);
  assert.deepEqual(
    chunks.map(({ position, start, content }) => [
      position,
      start,
      [...content].length,
    ]),
    [
      [0, 0, 1200],
      [1, 1000, 1200],
      [2, 2000, 210],
    ],
  );
  assert.equal(
    [...chunks[0].content].slice(-200).join(''),
    [...chunks[1].content].slice(0, 200).join(''),
  );
  assert.deepEqual(chunkText(sample), chunks);
  assert.equal(chunkText('x'.repeat(1200)).length, 1);
});
