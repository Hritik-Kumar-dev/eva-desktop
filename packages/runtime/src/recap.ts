// What Eva says out loud: a short plain recap, never paths, code or symbols.

/** Added to every agent prompt so the reply ends with something worth saying aloud. */
export const RECAP_INSTRUCTION =
  'End your reply with a final line that starts with "In short:" and says what you did in one or two plain sentences, as you would tell a colleague aloud. No file paths, file extensions, code, symbols or lists in that line.';

const CODE_EXTENSIONS = 'tsx?|jsx?|mjs|cjs|json|jsonc|md|mdx|css|scss|html|py|rs|go|java|kt|rb|php|sh|ya?ml|toml|lock|txt|sql|c|h|cpp|cs|swift';

/** Keep only a file's own name: "src/features/chat/ChatView.tsx:42" is said as "ChatView". */
function sayName(token: string): string {
  const name = token.replace(/(:\d+)+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  return name.replace(new RegExp(`\\.(${CODE_EXTENSIONS})$`, 'i'), '').replace(/^\./, '');
}

export function plainSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    // Paths: anything rooted, or with two separators, or ending in a known extension.
    .replace(/(?<![\w@.-])(?:~|\.{1,2})?[\\/][\w@.-]+(?:[\\/][\w@.-]*)*(?::\d+)*/g, (match) => sayName(match) || ' ')
    .replace(/[\w@.-]+(?:[\\/][\w@.-]+){2,}(?::\d+)*/g, sayName)
    .replace(new RegExp(`[\\w@-][\\w@./\\\\-]*\\.(?:${CODE_EXTENSIONS})\\b(?::\\d+)*`, 'gi'), sayName)
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, ' ')
    .replace(/\s*(->|=>|→)\s*/g, ' to ')
    .replace(/&/g, ' and ')
    .replace(/^\s*([-*+]|\d+\.)\s+/gm, '')
    .replace(/[`*#>|~^<>{}[\]()\\/_=]+/g, ' ')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const SPOKEN_LIMIT = 320;

/** The agent's own "In short:" line, or else the first couple of sentences. */
export function spokenRecap(reply: string): string {
  const marked = [...reply.matchAll(/(?:^|\n)[\s>*_#-]*in short\s*[:,-]\s*[*_]*/gi)].at(-1);
  const source = marked ? reply.slice(marked.index + marked[0].length).split(/\n\s*\n/)[0]! : reply;
  const spoken = plainSpeech(source);
  if (!spoken) return 'Done. The details are in the chat.';
  if (spoken.length <= SPOKEN_LIMIT && marked) return spoken;
  const sentences = spoken.split(/(?<=[.!?])\s+/);
  let short = sentences[0]!;
  if (sentences[1] && short.length + sentences[1].length < SPOKEN_LIMIT) short += ` ${sentences[1]}`;
  return short.length > SPOKEN_LIMIT ? `${short.slice(0, SPOKEN_LIMIT).replace(/\s+\S*$/, '')}.` : short;
}
