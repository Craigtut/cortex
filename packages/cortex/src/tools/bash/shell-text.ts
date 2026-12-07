/**
 * The text-level reading of a command the older checks use, without the
 * parser: split on shell operators, split into words, and find redirections.
 */

/**
 * Split a command string on shell operators (; && || |) while respecting
 * quoted strings. Returns the individual sub-commands.
 */
export function splitOnShellOperators(command: string): string[] {
  const subCommands: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let i = 0;

  while (i < command.length) {
    const ch = command[i]!;

    if (escaped) {
      current += ch;
      escaped = false;
      i++;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      current += ch;
      i++;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      i++;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      i++;
      continue;
    }

    // Only split when outside quotes
    if (!inSingle && !inDouble) {
      // Check for && or ||
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
        if (current.trim()) subCommands.push(current.trim());
        current = '';
        i += 2;
        continue;
      }

      // Check for single pipe (not ||) or semicolon
      if (ch === ';' || (ch === '|' && command[i + 1] !== '|')) {
        if (current.trim()) subCommands.push(current.trim());
        current = '';
        i++;
        continue;
      }
    }

    current += ch;
    i++;
  }

  if (current.trim()) subCommands.push(current.trim());

  return subCommands;
}

function readRedirectionOperator(command: string, index: number): string | null {
  let cursor = index;
  while (/\d/.test(command[cursor] ?? '')) cursor++;

  const fdPrefix = cursor > index ? command.slice(index, cursor) : '';
  const rest = command.slice(cursor);

  if (rest.startsWith('&>>')) return '&>>';
  if (rest.startsWith('&>')) return '&>';
  if (rest.startsWith('<<-')) return `${fdPrefix}<<-`;
  if (rest.startsWith('<<<')) return `${fdPrefix}<<<`;
  if (rest.startsWith('>>')) return `${fdPrefix}>>`;
  if (rest.startsWith('<<')) return `${fdPrefix}<<`;
  if (rest.startsWith('>|')) return `${fdPrefix}>|`;
  if (rest.startsWith('>&')) return `${fdPrefix}>&`;
  if (rest.startsWith('<>')) return `${fdPrefix}<>`;
  if (rest.startsWith('>')) return `${fdPrefix}>`;
  if (rest.startsWith('<')) return `${fdPrefix}<`;

  return null;
}

export function tokenizeShellWords(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let i = 0;

  const pushCurrent = () => {
    if (current) {
      tokens.push(current);
      current = '';
    }
  };

  while (i < command.length) {
    const ch = command[i]!;

    if (escaped) {
      current += ch;
      escaped = false;
      i++;
      continue;
    }

    if (ch === '\\' && !inSingle) {
      escaped = true;
      i++;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i++;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i++;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (/\s/.test(ch)) {
        pushCurrent();
        i++;
        continue;
      }

      const redirection = readRedirectionOperator(command, i);
      if (redirection) {
        pushCurrent();
        tokens.push(redirection);
        i += redirection.length;
        continue;
      }
    }

    current += ch;
    i++;
  }

  pushCurrent();
  return tokens;
}

function isRedirectionOperator(token: string): boolean {
  return /^(?:\d*)?(?:>|>>|>\||>&|<>|<|<<|<<-|<<<)$/.test(token) || token === '&>' || token === '&>>';
}

function isWriteRedirectionOperator(token: string): boolean {
  return /^(?:\d*)?(?:>|>>|>\||<>)$/.test(token) || token === '&>' || token === '&>>';
}

function isFileDescriptorTarget(token: string): boolean {
  return /^&(?:\d+|-)$/.test(token);
}

export function extractRedirectionWritePaths(tokens: string[]): string[] {
  const paths: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!isWriteRedirectionOperator(token)) continue;

    const target = tokens[i + 1];
    if (!target || isRedirectionOperator(target) || isFileDescriptorTarget(target)) continue;
    paths.push(target);
  }

  return paths;
}

export function removeRedirectionTokens(tokens: string[]): string[] {
  const result: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (isRedirectionOperator(token)) {
      const target = tokens[i + 1];
      if (target && !isRedirectionOperator(target)) i++;
      continue;
    }
    result.push(token);
  }

  return result;
}
