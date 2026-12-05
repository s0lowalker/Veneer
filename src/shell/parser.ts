type Connector = ";" | "&&" | "||";
type Quote = "'" | '"';

export interface ParsedSegment {
  command: string;
  connector: Connector;
  pipeline: string[][];
  reason?: string;
}

const precedence: Record<string, number> = {
  "+": 1,
  "-": 1,
  "*": 2,
  "/": 2,
  "%": 2,
  "**": 3,
};
const arithmeticLimit = 10n ** 4096n;

function checkMagnitude(value: bigint): bigint {
  if (value <= -arithmeticLimit || value >= arithmeticLimit) {
    throw new Error("arithmetic result exceeds 4096 digits");
  }
  return value;
}

function power(base: bigint, exponent: bigint): bigint {
  if (exponent < 0n || exponent > 16_384n) {
    throw new Error("arithmetic exponent is outside the supported range");
  }

  let result = 1n;
  while (exponent > 0n) {
    if ((exponent & 1n) !== 0n) {
      result = checkMagnitude(result * base);
    }
    exponent >>= 1n;
    if (exponent > 0n) {
      base = checkMagnitude(base * base);
    }
  }
  return result;
}

function calculate(left: bigint, operator: string, right: bigint): bigint {
  switch (operator) {
    case "+": return checkMagnitude(left + right);
    case "-": return checkMagnitude(left - right);
    case "*": return checkMagnitude(left * right);
    case "/": return left / right;
    case "%": return left % right;
    case "**": return power(left, right);
    default: throw new Error("invalid arithmetic operator");
  }
}

function expandArithmetic(source: string): string {
  if (source.length > 4096) {
    throw new Error("arithmetic expression exceeds 4096 characters");
  }

  const tokens = source.match(/0[xX][\da-fA-F]+|\d+|\*\*|\S/g) ?? [];
  let cursor = 0;

  function operand(depth: number): bigint {
    if (depth > 128) {
      throw new Error("arithmetic nesting exceeds 128 levels");
    }

    const token = tokens[cursor++];
    if (token === "(") {
      const value = expression(1, depth + 1);
      if (tokens[cursor++] !== ")") {
        throw new Error("unclosed arithmetic parenthesis");
      }
      return value;
    }
    if (token === "+" || token === "-") {
      const value = operand(depth + 1);
      return token === "-" ? -value : value;
    }
    if (!/^(?:\d+|0[xX][\da-fA-F]+)$/.test(token ?? "")) {
      throw new Error("expected an arithmetic integer");
    }
    return checkMagnitude(BigInt(/^0\d/.test(token) ? `0o${token}` : token));
  }

  function expression(minimum: number, depth: number): bigint {
    let value = operand(depth);
    while (cursor < tokens.length) {
      const operator = tokens[cursor];
      const rank = precedence[operator] ?? 0;
      if (rank < minimum) {
        break;
      }
      cursor++;
      const right = expression(operator === "**" ? rank : rank + 1, depth + 1);
      value = calculate(value, operator, right);
    }
    return value;
  }

  const result = expression(1, 0);
  if (cursor !== tokens.length) {
    throw new Error("unexpected token in arithmetic expression");
  }
  return result.toString();
}

function closingBacktick(source: string, open: number): number {
  for (let cursor = open + 1; cursor < source.length; cursor++) {
    if (source[cursor] === "\\") {
      cursor++;
    } else if (source[cursor] === "`") {
      return cursor;
    }
  }
  return -1;
}

function closingDelimiter(source: string, start: number, open: string, close: string): number {
  const scopes: { open: string; close: string; depth: number; quote?: Quote }[] = [{ open, close, depth: 1 }];
  for (let cursor = start + 1; cursor < source.length; cursor++) {
    const scope = scopes[scopes.length - 1];
    const char = source[cursor];
    const next = source[cursor + 1];
    if (char === "\\" && scope.quote !== "'") {
      cursor++;
    } else if (char === scope.quote) {
      scope.quote = undefined;
    } else if (scope.quote === "'") {
      continue;
    } else if (char === "`") {
      cursor = closingBacktick(source, cursor);
      if (cursor === -1) {
        return -1;
      }
    } else if (char === "$" && (next === "(" || next === "{")) {
      scopes.push({ open: next, close: next === "(" ? ")" : "}", depth: 1 });
      cursor++;
    } else if (!scope.quote) {
      if (char === "'" || char === '"') {
        scope.quote = char;
      } else if (char === scope.open) {
        scope.depth++;
      } else if (char === scope.close && --scope.depth === 0) {
        scopes.pop();
        if (scopes.length === 0) {
          return cursor;
        }
      }
    }
  }
  return -1;
}

export function parseShell(source: string): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  let connector: Connector = ";";
  let quote: Quote | undefined;
  let start = 0;
  let word: string | undefined;
  let argv: string[] = [];
  let pipeline: string[][] = [];
  let reason: string | undefined;

  function append(text: string): void {
    word = (word ?? "") + text;
  }

  function finishWord(): void {
    if (word !== undefined) {
      argv.push(word);
      word = undefined;
    }
  }

  function finishCommand(): void {
    finishWord();
    if (argv.length === 0) {
      reason ??= "expected a command";
    } else {
      pipeline.push(argv);
      argv = [];
    }
  }

  function finishSegment(end: number, next: Connector, width: number): void {
    finishCommand();
    segments.push({ command: source.slice(start, end).trim(), connector, pipeline, reason });
    connector = next;
    start = end + width;
    pipeline = [];
    reason = undefined;
  }

  for (let cursor = 0; cursor < source.length; cursor++) {
    const char = source[cursor];
    const next = source[cursor + 1];

    if (char === quote) {
      quote = undefined;
      continue;
    }
    if (quote === "'") {
      append(char);
      continue;
    }
    if (char === "\\") {
      if (next === undefined) {
        reason ??= "unfinished escape";
      } else if (!quote || /[$`"\\\n]/.test(next)) {
        if (next !== "\n") {
          append(next);
        }
        cursor++;
      } else {
        append(char);
      }
      continue;
    }
    if (char === "$" && next === "(") {
      const close = closingDelimiter(source, cursor + 1, "(", ")");
      if (close === -1) {
        reason ??= "unclosed substitution";
        break;
      }
      if (source[cursor + 2] === "(" && source[close - 1] === ")") {
        try {
          append(expandArithmetic(source.slice(cursor + 3, close - 1)));
        } catch (error) {
          reason ??= error instanceof Error ? error.message : "invalid arithmetic expansion";
        }
      } else {
        reason ??= "command substitution is unsupported";
      }
      cursor = close;
      continue;
    }
    if (char === "$" && next === "{") {
      reason ??= "variable expansion is unsupported";
      const close = closingDelimiter(source, cursor + 1, "{", "}");
      if (close === -1) {
        break;
      }
      cursor = close;
      continue;
    }
    if (char === "$" && next && /[a-zA-Z0-9_@*#?$!-]/.test(next)) {
      reason ??= "variable expansion is unsupported";
    }
    if (char === "`") {
      reason ??= "command substitution is unsupported";
      const close = closingBacktick(source, cursor);
      if (close === -1) {
        break;
      }
      cursor = close;
      continue;
    }
    if (quote) {
      append(char);
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      append("");
    } else if ((char === "&" || char === "|") && next === char) {
      finishSegment(cursor, char === "&" ? "&&" : "||", 2);
      cursor++;
    } else if (char === "|") {
      finishCommand();
    } else if (char === ";" || char === "\n") {
      if (char === ";" || word !== undefined || argv.length > 0 || reason) {
        finishSegment(cursor, ";", 1);
      }
    } else if (char === " " || char === "\t" || char === "\r") {
      finishWord();
    } else if (char === "<" || char === ">" || char === "&") {
      reason ??= char === "&" ? "background execution is unsupported" : "redirection is unsupported";
    } else if (char === "(") {
      reason ??= "subshells are unsupported";
      const close = closingDelimiter(source, cursor, "(", ")");
      if (close === -1) {
        break;
      }
      cursor = close;
    } else if (char === ")") {
      reason ??= "unexpected parenthesis";
    } else {
      append(char);
    }
  }

  if (quote) {
    reason ??= "unclosed quote";
  }
  if (reason || pipeline.length > 0 || argv.length > 0 || word !== undefined) {
    finishSegment(source.length, ";", 0);
  } else if (connector !== ";") {
    segments[segments.length - 1].reason ??= "missing command after conditional operator";
  }
  return segments;
}
