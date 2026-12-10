const { readFileSync } = require('node:fs');

const maxCharacters = Number(process.argv[2]);
const maxBytes = Number(process.argv[3]);
let text;
try {
  const bytes = readFileSync(0);
  if (bytes.length > maxBytes) process.exit(4);
  text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
} catch {
  process.exit(2);
}
text = text.replace(/\r\n?/g, '\n').trim();
if (!text) process.exit(3);
let characters = 0;
for (const character of text) {
  if (character !== '\n' && character !== '\t' && /\p{Cc}/u.test(character))
    process.exit(2);
  if (++characters > maxCharacters) process.exit(4);
}
process.stdout.write(text);
