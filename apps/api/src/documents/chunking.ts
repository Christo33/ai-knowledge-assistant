const CHUNK_SIZE = 1200;
const OVERLAP = 200;

export function chunkText(text: string) {
  const characters = Array.from(text);
  const chunks: { position: number; start: number; content: string }[] = [];
  for (
    let start = 0;
    start < characters.length;
    start += CHUNK_SIZE - OVERLAP
  ) {
    const end = start + CHUNK_SIZE;
    chunks.push({
      position: chunks.length,
      start,
      content: characters.slice(start, end).join(''),
    });
    if (end >= characters.length) break;
  }
  return chunks;
}

export type DocumentChunkInput = ReturnType<typeof chunkText>[number];
