// Bounded shell tokenization for the safe-operations matcher.
// This is intentionally a scanner for the syntax the matcher needs, not a
// general shell parser.

export interface ParsedCommand {
  readonly text: string;
  readonly words: readonly string[];
  readonly unsafeWords: readonly boolean[];
  readonly operatorWords: readonly boolean[];
  readonly separatorBefore: string | null;
}

export interface ScanResult {
  readonly commands: readonly ParsedCommand[];
  readonly nested: readonly string[];
  readonly malformed: boolean;
}

function hasBraceExpansion(value: string): boolean {
  let braceDepth = 0;
  let hasTopLevelSeparator = false;
  let previousTopLevelDot = false;
  for (const char of value) {
    if (char === "{") {
      braceDepth += 1;
      if (braceDepth === 1) hasTopLevelSeparator = false;
      previousTopLevelDot = false;
    } else if (char === "}") {
      if (braceDepth === 1 && hasTopLevelSeparator) return true;
      if (braceDepth > 0) braceDepth -= 1;
      previousTopLevelDot = false;
    } else if (braceDepth === 1) {
      if (char === "," || (char === "." && previousTopLevelDot)) hasTopLevelSeparator = true;
      previousTopLevelDot = char === ".";
    } else {
      previousTopLevelDot = false;
    }
  }
  return false;
}

function decodeAnsiCEscape(command: string, slashAt: number): {
  readonly value: string;
  readonly end: number;
  readonly known: boolean;
} {
  const escaped = command[slashAt + 1];
  if (escaped === undefined) return { value: "", end: slashAt, known: false };
  const simple = {
    a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r",
    t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
  } as const satisfies Record<string, string>;
  if (Object.hasOwn(simple, escaped)) {
    return { value: simple[escaped as keyof typeof simple], end: slashAt + 1, known: true };
  }
  if (escaped === "c") {
    const controlled = command[slashAt + 2];
    if (controlled === undefined || controlled === "'") return { value: "", end: slashAt + 1, known: false };
    return { value: String.fromCharCode(controlled.toUpperCase().charCodeAt(0) ^ 0x40), end: slashAt + 2, known: true };
  }
  if (escaped === "x" || escaped === "u" || escaped === "U") {
    const limit = escaped === "x" ? 2 : escaped === "u" ? 4 : 8;
    const digits = command.slice(slashAt + 2, slashAt + 2 + limit).match(/^[0-9A-Fa-f]+/)?.[0] ?? "";
    if (!digits) return { value: "", end: slashAt + 1, known: false };
    const codePoint = Number.parseInt(digits, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return { value: "", end: slashAt + 1 + digits.length, known: false };
    }
    return { value: String.fromCodePoint(codePoint), end: slashAt + 1 + digits.length, known: true };
  }
  if (/[0-7]/.test(escaped)) {
    const octal = command.slice(slashAt + 1, slashAt + 4).match(/^[0-7]{1,3}/)?.[0] ?? escaped;
    return { value: String.fromCharCode(Number.parseInt(octal, 8)), end: slashAt + octal.length, known: true };
  }
  return { value: escaped, end: slashAt + 1, known: false };
}

export function scanSafeOpsCommand(command: string): ScanResult {
  const commands: ParsedCommand[] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let unsafeWords: boolean[] = [];
  let operatorWords: boolean[] = [];
  let word = "";
  let wordStarted = false;
  let wordHasUnsafeExpansion = false;
  let wordTruncatedAtNul = false;
  let unquotedWord = "";
  let start = 0;
  let separatorBefore: string | null = null;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let malformed = false;
  let caseMode = false;

  const finishWord = () => {
    if (wordStarted) {
      const isTestDelimiter = ["[", "[[", "]", "]]"].includes(word);
      words.push(word);
      unsafeWords.push((wordHasUnsafeExpansion && !isTestDelimiter) || hasBraceExpansion(unquotedWord));
      operatorWords.push(false);
      if (word === "case") caseMode = true;
      else if (word === "esac") caseMode = false;
    }
    word = "";
    wordStarted = false;
    wordHasUnsafeExpansion = false;
    wordTruncatedAtNul = false;
    unquotedWord = "";
  };
  const finishCommand = (end: number, separator: string | null) => {
    finishWord();
    if (words.length) commands.push({ text: command.slice(start, end).trim(), words, unsafeWords, operatorWords, separatorBefore });
    words = [];
    unsafeWords = [];
    operatorWords = [];
    start = end + (separator?.length ?? 0);
    separatorBefore = separator;
  };
  const finishRedirect = (operator: string) => {
    if (wordStarted && /^\d+$/.test(word)) {
      word = "";
      wordStarted = false;
      wordHasUnsafeExpansion = false;
      wordTruncatedAtNul = false;
      unquotedWord = "";
    } else finishWord();
    words.push(operator);
    unsafeWords.push(false);
    operatorWords.push(true);
  };
  const takeNested = (at: number, close: ")" | "`"): number => {
    let innerQuote: "'" | '"' | null = null;
    let innerEscaped = false;
    let level = 1;
    const contentStart = at;
    for (let index = at; index < command.length; index += 1) {
      const char = command[index]!;
      if (innerEscaped) { innerEscaped = false; continue; }
      if (char === "\\" && innerQuote !== "'") { innerEscaped = true; continue; }
      if (innerQuote) { if (char === innerQuote) innerQuote = null; continue; }
      if (char === "'" || char === '"') { innerQuote = char; continue; }
      if (close === ")" && char === "(") level += 1;
      if ((close === ")" && char === ")" && --level === 0) || (close === "`" && char === "`")) {
        nested.push(command.slice(contentStart, index));
        return index;
      }
    }
    malformed = true;
    return command.length;
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) { if (!wordTruncatedAtNul) word += char; wordStarted = true; escaped = false; continue; }
    if (char === "\\" && quote !== "'") {
      if (command[index + 1] === "\n") { index += 1; continue; }
      escaped = true;
      wordStarted = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else if (quote === '"' && char === "$" && command[index + 1] === "(") {
        wordHasUnsafeExpansion = true;
        index = takeNested(index + 2, ")");
      } else if (quote === '"' && char === "$") {
        wordHasUnsafeExpansion = true;
        word += char;
      } else if (quote === '"' && char === "`") {
        wordHasUnsafeExpansion = true;
        index = takeNested(index + 1, "`");
      } else if (!wordTruncatedAtNul) word += char;
      wordStarted = true;
      continue;
    }
    if (char === "$" && command[index + 1] === "'") {
      wordStarted = true;
      index += 2;
      for (; index < command.length && command[index] !== "'"; index += 1) {
        if (command[index] !== "\\") {
          if (!wordTruncatedAtNul) word += command[index];
          continue;
        }
        const decoded = decodeAnsiCEscape(command, index);
        if (!wordTruncatedAtNul) {
          const nulAt = decoded.value.indexOf("\0");
          word += nulAt < 0 ? decoded.value : decoded.value.slice(0, nulAt);
          wordTruncatedAtNul = nulAt >= 0;
        }
        wordHasUnsafeExpansion ||= !decoded.known;
        index = decoded.end;
      }
      if (command[index] !== "'") malformed = true;
      continue;
    }
    if (char === "$" && command[index + 1] === '"') { quote = '"'; wordStarted = true; index += 1; continue; }
    if (char === "'" || char === '"') { quote = char; wordStarted = true; continue; }
    if (char === "$" && command[index + 1] === "(") {
      wordHasUnsafeExpansion = true;
      index = takeNested(index + 2, ")");
      wordStarted = true;
      continue;
    }
    if (char === "$") wordHasUnsafeExpansion = true;
    if (char === "`") {
      wordHasUnsafeExpansion = true;
      index = takeNested(index + 1, "`");
      wordStarted = true;
      continue;
    }
    const functionName = wordStarted ? word : words.at(-1);
    if (char === "(" && command[index + 1] === ")" &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(functionName ?? "")) {
      let functionBodyAt = index + 2;
      while (/\s/.test(command[functionBodyAt] ?? "")) functionBodyAt += 1;
      if (command[functionBodyAt] === "{") {
        words = [];
        unsafeWords = [];
        operatorWords = [];
        word = "";
        wordStarted = false;
        wordHasUnsafeExpansion = false;
        wordTruncatedAtNul = false;
        unquotedWord = "";
        index += 1;
        continue;
      }
    }
    if (char === "(") { index = takeNested(index + 1, ")"); continue; }
    if (char === ")") {
      if (caseMode) finishCommand(index, ")");
      else malformed = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (char === "\n") finishCommand(index, "\n");
      else finishWord();
      continue;
    }
    const triple = command.slice(index, index + 3);
    const pair = command.slice(index, index + 2);
    if (triple === "&>>") {
      finishRedirect(triple);
      index += 2;
      continue;
    }
    if (pair === "&&" || pair === "||" || pair === "|&") {
      finishCommand(index, pair);
      index += 1;
      continue;
    }
    if (["<<", ">>", ">|", "&>", ">&"].includes(pair)) {
      finishRedirect(pair);
      index += 1;
      continue;
    }
    if (char === ";" || char === "|" || char === "&") { finishCommand(index, char); continue; }
    if (char === ">" || char === "<") {
      finishRedirect(char);
      continue;
    }
    if (!wordTruncatedAtNul) word += char;
    wordStarted = true;
    unquotedWord += char;
    if (char === "*" || char === "?" || char === "[") wordHasUnsafeExpansion = true;
  }
  if (quote || escaped) malformed = true;
  finishCommand(command.length, null);
  return { commands, nested, malformed };
}
