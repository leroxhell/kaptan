export const MAX_LOG_LINES = 8000;
export const MAX_LOG_CHARS = 2_000_000;
export const MAX_LINE_CHARS = 32_768;
export function boundedLogText(text: string) {
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)} … [строка обрезана]` : text;
}
export function appendLogLines<T extends { text: string }>(current: T[], extra: T[]): T[] {
  const next = [...current, ...extra].slice(-MAX_LOG_LINES);
  let size = 0, start = next.length;
  while (start > 0 && size + next[start - 1].text.length <= MAX_LOG_CHARS) size += next[--start].text.length;
  return next.slice(start);
}
