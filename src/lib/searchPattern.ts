import { RE2JS, RE2JSSyntaxException } from "re2js";

export interface SearchPattern {
  error: string | null;
  test: (text: string) => boolean;
  ranges: (text: string) => [number, number][];
}

export const REGEXP_HELP = "Regexp · без учёта регистра. Примеры: crocs, ^crocs, crocs$, crocs|postgres, api-[0-9]+. Вводите шаблон без разделителей /. Look-around и обратные ссылки не поддерживаются.";

const MAX_PATTERN_LENGTH = 256;
const MAX_PROGRAM_SIZE = 512;
const CACHE_SIZE = 8;
const cache = new Map<string, SearchPattern>();
const invalid = (error: string): SearchPattern => ({ error, test: () => false, ranges: () => [] });

export function compileSearchPattern(source: string): SearchPattern {
  if (source.length > MAX_PATTERN_LENGTH) return invalid(`Regexp слишком длинный (максимум ${MAX_PATTERN_LENGTH} символов).`);
  const cached = cache.get(source);
  if (cached) return cached;
  let result: SearchPattern;
  try {
    const pattern = RE2JS.compile(source, RE2JS.CASE_INSENSITIVE);
    result = pattern.programSize() > MAX_PROGRAM_SIZE
      ? invalid("Regexp слишком сложный. Сократите шаблон или уменьшите повторения.")
      : {
          error: null,
          test: (text) => pattern.test(text),
          ranges: (text) => {
            const ranges: [number, number][] = [];
            const matcher = pattern.matcher(text);
            for (let n = 0; n < 128 && matcher.find(); n++) {
              if (matcher.end() > matcher.start()) ranges.push([matcher.start(), matcher.end()]);
            }
            return ranges;
          },
        };
  } catch (error) {
    const detail = error instanceof RE2JSSyntaxException ? error.getDescription() : "некорректный или неподдерживаемый шаблон";
    result = invalid(`Regexp: ${detail}. Проверьте скобки и экранирование; look-around и обратные ссылки не поддерживаются.`);
  }
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(source, result);
  return result;
}
