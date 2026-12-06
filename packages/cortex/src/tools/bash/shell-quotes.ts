/**
 * Per-character quote context. Describes the quoting state at a given position.
 */
export type QuoteContext = 'none' | 'single' | 'double' | 'backtick' | 'escaped';

/**
 * Analyze the quoting context of each character in a shell command.
 * Returns an array of QuoteContext values, one per character, indicating
 * whether that position is inside single quotes, double quotes, backticks,
 * escaped, or unquoted. Handles nested escapes correctly (e.g., `\"` inside
 * double quotes keeps the next character as "double", not "escaped").
 */
export function analyzeQuoteState(command: string): QuoteContext[] {
  const states: QuoteContext[] = new Array(command.length);
  let context: 'none' | 'single' | 'double' | 'backtick' = 'none';
  // Track the context to return to when a backtick closes (for backtick-in-double-quote)
  let returnContext: 'none' | 'double' = 'none';

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (context === 'single') {
      // Inside single quotes, only a closing single quote ends the context.
      // No escape processing at all inside single quotes.
      if (ch === "'") {
        states[i] = 'none';
        context = 'none';
      } else {
        states[i] = 'single';
      }
      continue;
    }

    if (context === 'double') {
      // Inside double quotes, backslash only escapes: $, `, ", \, and newline.
      if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]!;
        if ('$`"\\'.includes(next) || next === '\n') {
          states[i] = 'escaped';
          states[i + 1] = 'escaped';
          i++; // skip the escaped character
          continue;
        }
      }
      if (ch === '"') {
        states[i] = 'none';
        context = 'none';
      } else if (ch === '`') {
        // Backticks nest inside double quotes. Track return context so we
        // resume double-quote context when the backtick closes.
        states[i] = 'backtick';
        returnContext = 'double';
        context = 'backtick';
      } else {
        states[i] = 'double';
      }
      continue;
    }

    if (context === 'backtick') {
      if (ch === '\\' && i + 1 < command.length) {
        states[i] = 'escaped';
        states[i + 1] = 'escaped';
        i++;
        continue;
      }
      if (ch === '`') {
        states[i] = returnContext === 'double' ? 'double' : 'none';
        context = returnContext;
        returnContext = 'none';
      } else {
        states[i] = 'backtick';
      }
      continue;
    }

    // context === 'none' (unquoted)
    if (ch === '\\' && i + 1 < command.length) {
      states[i] = 'escaped';
      states[i + 1] = 'escaped';
      i++;
      continue;
    }

    if (ch === "'") {
      states[i] = 'single'; // the quote character itself is "in" single-quote context
      context = 'single';
      continue;
    }

    if (ch === '"') {
      states[i] = 'double';
      context = 'double';
      continue;
    }

    if (ch === '`') {
      states[i] = 'backtick';
      context = 'backtick';
      continue;
    }

    states[i] = 'none';
  }

  return states;
}

/**
 * A standalone grep search with a literal pattern and plain filename operands.
 * A wrapper or pipeline can give the same quoted bytes to a code interpreter.
 * Only this argument position justifies relaxing an existing operator block.
 */
const literalGrepSearch = /^[ \t]*grep[ \t]+(?:-n[ \t]+)?"(?:[a-zA-Z0-9_.: ]|\\["|])+"(?:[ \t]+[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*[ \t]*$/;

export function matchesUnquotedOperator(pattern: RegExp, command: string, states: QuoteContext[]): boolean {
  const conservativeView = command.replace(/"[^"]*"|'[^']*'/g, (word) => word[0]! + word[0]!);
  const previouslyBlocked = pattern.test(conservativeView);
  if (/[$`#\n]|<</.test(command) || states.at(-1) !== 'none') {
    return previouslyBlocked;
  }
  if (previouslyBlocked && !literalGrepSearch.test(command)) return true;
  const unquoted = command.split('').map((ch, i) =>
    states[i] === 'single' || states[i] === 'double' ? ' ' : ch,
  ).join('');
  return pattern.test(unquoted);
}
