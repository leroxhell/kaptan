export const MAX_COMMAND_MATCHES = 8;

export function commandScore(query: string, text: string): number {
  const target = text.toLowerCase();
  let total = 0;
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = target.indexOf(word);
    if (at >= 0) { total += 1000 - Math.min(at, 999); continue; }
    let qi = 0, score = 0, previous = -2;
    for (let i = 0; i < target.length && qi < word.length; i++) {
      if (target[i] !== word[qi]) continue;
      score += i === previous + 1 ? 3 : 1;
      previous = i;
      qi++;
    }
    if (qi < word.length) return -1;
    total += score;
  }
  return total;
}

export function rankCommands<T extends { label: string; hint?: string; keywords?: string }>(commands: readonly T[], query: string): T[] {
  if (!query.trim()) return [];
  return commands
    .map((command, order) => ({ command, order, score: commandScore(query, `${command.label} ${command.hint ?? ""} ${command.keywords ?? ""}`) }))
    .filter((match) => match.score >= 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, MAX_COMMAND_MATCHES)
    .map((match) => match.command);
}
