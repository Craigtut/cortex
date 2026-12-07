/**
 * Obfuscation and injection detection: regex and quote-aware text guards.
 * Some apply to every command (encoded payloads, invisible characters, reads
 * of process secrets, download-and-execute); the others existed because there
 * was no parser, and apply only to a command the parser did not read in full.
 */

import type { SafetyCheckResult } from './check-result.js';
import { analyzeQuoteState, matchesUnquotedOperator, type QuoteContext } from './shell-quotes.js';

/**
 * Strip invisible Unicode characters that could be used for obfuscation.
 */
export function stripInvisibleChars(command: string): string {
  // Zero-width characters, BiDi markers, variation selectors, tag characters
  return command.replace(
    /[\u200B-\u200F\u2028-\u202F\uFEFF\u00AD\u034F\u061C\u180E\u2060-\u2069\uFFF9-\uFFFB\u{E0001}-\u{E007F}\u{FE00}-\u{FE0F}]/gu,
    '',
  );
}

/**
 * Safe URL allowlist for download-and-execute patterns.
 */
const SAFE_DOWNLOAD_URLS: Array<{ host: string; pathPrefix?: string | undefined }> = [
  { host: 'brew.sh' },
  { host: 'get.pnpm.io' },
  { host: 'bun.sh', pathPrefix: '/install' },
  { host: 'sh.rustup.rs' },
  { host: 'get.docker.com' },
  { host: 'install.python-poetry.org' },
  { host: 'raw.githubusercontent.com', pathPrefix: '/Homebrew/' },
  { host: 'raw.githubusercontent.com', pathPrefix: '/nvm-sh/nvm/' },
];

/**
 * Check if a URL is in the safe download allowlist.
 */
function isSafeDownloadUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    // Reject URLs with credentials
    if (parsed.username || parsed.password) return false;

    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname;

    for (const entry of SAFE_DOWNLOAD_URLS) {
      if (host === entry.host || host === `www.${entry.host}`) {
        if (!entry.pathPrefix || pathname.startsWith(entry.pathPrefix)) {
          return true;
        }
      }
    }
  } catch {
    // Invalid URL
  }
  return false;
}

/**
 * Extract URLs from a command string.
 */
function extractUrls(command: string): string[] {
  const urlRegex = /https?:\/\/[^\s'"]+/g;
  return command.match(urlRegex) ?? [];
}

interface ObfuscationPattern {
  /**
   * True for a guard against a command being split or quoted differently from
   * how the shell reads it. It existed because there was no parser, and is
   * skipped when the parser has read the whole command.
   */
  splitterGuard?: boolean;
  pattern: RegExp;
  description: string;
  /** When true, only match against unquoted portions of the command. */
  quoteAware?: boolean;
}

/**
 * Unix obfuscation and injection patterns.
 */
const UNIX_OBFUSCATION_PATTERNS: ObfuscationPattern[] = [
  // Encoded execution
  { pattern: /base64\s+(-d|--decode)\s*\|.*\b(ba)?sh\b/i, description: 'Base64 decode piped to shell' },
  { pattern: /xxd\s+-r\s*\|.*\b(ba)?sh\b/i, description: 'Hex decode piped to shell' },
  { pattern: /printf\s+.*\\x.*\|.*\b(ba)?sh\b/i, description: 'Printf escape sequences piped to shell' },
  // Eval injection
  { pattern: /\beval\s+.*(\$\(|`|base64|\\x|\\[0-7])/i, description: 'Eval with encoded/obfuscated input' },
  // Heredoc execution
  { pattern: /<<\s*['"]?\w+['"]?\s*\n.*\b(ba)?sh\b/is, description: 'Heredoc used to construct and execute commands', splitterGuard: true },
  // Escape sequences
  { pattern: /\$'\\[0-7]{3}.*\\[0-7]{3}'/, description: 'Bash octal escape sequences constructing commands' },
  { pattern: /\$'\\x[0-9a-f]{2}.*\\x[0-9a-f]{2}'/i, description: 'Bash hex escape sequences constructing commands' },
  // Polyglot injection
  { pattern: /python[23]?\s+-c\s+.*(?:base64|eval|exec|__import__)/i, description: 'Python with obfuscation patterns' },
  { pattern: /perl\s+-e\s+.*(?:eval|unpack|decode_base64)/i, description: 'Perl with obfuscation patterns' },
  { pattern: /ruby\s+-e\s+.*(?:eval|Base64|decode64)/i, description: 'Ruby with obfuscation patterns' },
  // Variable obfuscation
  { pattern: /\w+=[^;]*;\s*\w+=[^;]*;\s*\$\{?\w+\}?\$\{?\w+\}?/i, description: 'Variable assignment chains constructing commands', splitterGuard: true },
  // Process substitution with remote content
  { pattern: /<\(.*(?:curl|wget|nc)\s+/i, description: 'Remote content via process substitution' },
  // Shell metacharacters — uses quote-aware matching in checkObfuscation()
  // so that legitimate regex patterns inside quotes (e.g., grep "foo\|bar") are not flagged.
  { pattern: /\\[;&|]/, description: 'Backslash-escaped operators or whitespace', quoteAware: true, splitterGuard: true },
  { pattern: /[\u200B\u200C\u200D\uFEFF\u00A0]/, description: 'Unicode whitespace characters' },
  { pattern: /[\x00-\x08\x0E-\x1F]/, description: 'Control characters in command' },
  { pattern: /\w#\w/, description: 'Mid-word hash (potential comment injection)', splitterGuard: true },
  { pattern: /['"]-+\w/, description: 'Obfuscated flags via quotes', splitterGuard: true },
  // Structural
  { pattern: /#.*['"].*\n/, description: 'Comment/quote desync pattern', splitterGuard: true },
  { pattern: /'[^']*\n[^']*'/, description: 'Embedded newlines in single-quoted strings', splitterGuard: true },
  { pattern: /[|;&]\s*$/, description: 'Incomplete command (trailing pipe or semicolon)', splitterGuard: true },
  // NOTE: IFS manipulation and /proc access are handled by dedicated
  // quote-aware validators below (checkIfsInjection, checkProcSysAccess).
];

/**
 * PowerShell obfuscation patterns.
 */
const PS_OBFUSCATION_PATTERNS: ObfuscationPattern[] = [
  { pattern: /-EncodedCommand\b/i, description: 'PowerShell encoded command' },
  { pattern: /\[Convert\]::FromBase64String.*\|\s*iex/i, description: 'Base64 decode piped to Invoke-Expression' },
  { pattern: /Invoke-Expression\s+.*(\+|\[char\]|\.Replace)/i, description: 'Invoke-Expression with constructed strings' },
  { pattern: /Net\.WebClient.*DownloadString.*\|\s*iex/i, description: 'Download cradle piped to iex' },
  { pattern: /Invoke-WebRequest.*\|\s*iex/i, description: 'Web request piped to Invoke-Expression' },
  { pattern: /Start-Process.*-WindowStyle\s+Hidden/i, description: 'Hidden process execution' },
  { pattern: /\[Reflection\.Assembly\]::Load/i, description: 'Reflection-based assembly loading' },
  { pattern: /-ExecutionPolicy\s+Bypass/i, description: 'Execution policy bypass' },
];

/**
 * Extract the unquoted portions of a command using the quote state machine.
 * Returns a string where quoted characters are replaced with spaces (preserving
 * positions) so that regex matches on the result correspond to unquoted regions.
 */
function getUnquotedText(command: string, states: QuoteContext[]): string {
  const chars: string[] = [];
  for (let i = 0; i < command.length; i++) {
    chars.push(states[i] === 'none' ? command[i]! : ' ');
  }
  return chars.join('');
}

// ---------------------------------------------------------------------------
// Validator 2: Enhanced IFS Injection
// ---------------------------------------------------------------------------

/**
 * Detect IFS variable manipulation in unquoted context.
 * `IFS=` inside quotes is harmless (just a string literal).
 * Unquoted `IFS=` is a shell variable assignment that can enable attacks.
 */
export function checkIfsInjection(command: string, states: QuoteContext[]): SafetyCheckResult {
  const unquoted = getUnquotedText(command, states);
  if (/\bIFS\s*=/.test(unquoted)) {
    return {
      allowed: false,
      reason: 'Obfuscation pattern detected: IFS variable manipulation',
    };
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Validator 3: Enhanced proc/sys Access
// ---------------------------------------------------------------------------

/**
 * Sensitive paths under /proc and /sys that can be used for exfiltration
 * or system introspection attacks.
 */
const PROC_SYS_PATTERNS: RegExp[] = [
  // /proc exfiltration vectors
  /\/proc\/[^/]*\/environ/,
  /\/proc\/[^/]*\/cmdline/,
  /\/proc\/[^/]*\/maps/,
  /\/proc\/[^/]*\/mem\b/,
  /\/proc\/[^/]*\/fd\//,
  /\/proc\/[^/]*\/exe\b/,
  /\/proc\/[^/]*\/cwd\b/,
  /\/proc\/[^/]*\/root\b/,
  /\/proc\/[^/]*\/mountinfo/,
  /\/proc\/[^/]*\/status/,
  // /sys sensitive paths
  /\/sys\/class\/net\b/,
  /\/sys\/kernel\//,
  /\/sys\/firmware\//,
  /\/sys\/fs\/cgroup\//,
];

/**
 * Detect access to sensitive /proc and /sys paths in unquoted context.
 * Quoted references (e.g., `echo "/proc/self/environ"`) are harmless string
 * literals. Unquoted references indicate actual filesystem access attempts.
 */
export function checkProcSysAccess(command: string, states: QuoteContext[]): SafetyCheckResult {
  const unquoted = getUnquotedText(command, states);
  for (const pattern of PROC_SYS_PATTERNS) {
    if (pattern.test(unquoted)) {
      return {
        allowed: false,
        reason: 'Obfuscation pattern detected: Access to sensitive /proc or /sys path',
      };
    }
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Validator 4: jq system() Blocking
// ---------------------------------------------------------------------------

/**
 * Detect jq command abuse: system() calls, @sh filter for shell injection,
 * and -n with module imports that could load malicious jq modules.
 */
export function checkJqAbuse(command: string): SafetyCheckResult {
  // Only check commands that invoke jq
  if (!/\bjq\b/.test(command)) {
    return { allowed: true };
  }

  // Block jq filters containing system( -- executes shell commands from jq
  // Use dotAll (s) flag so multi-line jq filters are caught
  if (/\bjq\b.*\bsystem\s*\(/s.test(command)) {
    return {
      allowed: false,
      reason: 'Obfuscation pattern detected: jq system() call can execute arbitrary shell commands',
    };
  }

  // Block @sh filter used for shell injection
  if (/\bjq\b.*@sh\b/s.test(command)) {
    return {
      allowed: false,
      reason: 'Obfuscation pattern detected: jq @sh filter can be used for shell injection',
    };
  }

  // Block jq -n with import/include (module loading)
  if (/\bjq\b\s+.*-n\b.*\b(import|include)\b/s.test(command) || /\bjq\b\s+.*\b(import|include)\b.*-n\b/s.test(command)) {
    return {
      allowed: false,
      reason: 'Obfuscation pattern detected: jq module import with -n flag',
    };
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Validator 5: ANSI-C Quoting Detection
// ---------------------------------------------------------------------------

/**
 * Detect ANSI-C quoting ($'...') with hex or octal escape sequences that
 * encode potentially dangerous content. Simple escapes like $'\n' and $'\t'
 * are legitimate and allowed.
 */
export function checkAnsiCQuoting(command: string): SafetyCheckResult {
  // Match $'...' patterns. We need to find all ANSI-C quoted strings and
  // check if they contain hex (\xHH) or octal (\0NNN or \NNN with 3 digits) escapes.
  const ansiCPattern = /\$'([^'\\]*(?:\\.[^'\\]*)*)'/g;
  let match: RegExpExecArray | null;

  while ((match = ansiCPattern.exec(command)) !== null) {
    const content = match[1] ?? '';

    // Check for hex escapes (\xH or \xHH)
    const hasHex = /\\x[0-9a-fA-F]{1,2}/.test(content);
    // Check for octal escapes: \NNN with 1-3 digits (so \57 and \057 both
    // match), including a leading \0. Aligns with the catastrophic floor's
    // ANSI-C decoder, which resolves these to real bytes.
    const hasOctal = /\\[0-7]{1,3}/.test(content);

    if (hasHex || hasOctal) {
      return {
        allowed: false,
        reason: 'Obfuscation pattern detected: ANSI-C quoting with hex/octal escapes can encode hidden commands',
      };
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Validator 6: Enhanced Heredoc Validation
// ---------------------------------------------------------------------------

/**
 * Detect heredoc patterns and validate their content. Unquoted heredoc
 * delimiters (<<EOF) allow variable expansion and command substitution in
 * the body, which can be used for injection. Quoted delimiters (<<'EOF')
 * are treated as literal text and are safe.
 */
export function checkHeredocInjection(command: string): SafetyCheckResult {
  // Match heredoc operators: <<[-]?DELIMITER or <<[-]?"DELIMITER" or <<[-]?'DELIMITER'
  // We look for the delimiter, then try to find the body if it is inline (multi-line command).
  const heredocPattern = /<<-?\s*(["']?)(\w+)\1/g;
  let match: RegExpExecArray | null;

  while ((match = heredocPattern.exec(command)) !== null) {
    const quoteChar = match[1] ?? '';
    const delimiter = match[2] ?? '';
    const isQuoted = quoteChar !== '';

    if (isQuoted || !delimiter) {
      // Quoted heredocs are safe (no expansion), skip
      continue;
    }

    // For unquoted heredocs, check if the body (text after the delimiter line
    // and before the closing delimiter) contains injection patterns.
    const afterMatch = command.substring(match.index + match[0].length);

    // The body starts after a newline following the heredoc operator
    const newlineIdx = afterMatch.indexOf('\n');
    if (newlineIdx === -1) continue; // no body present in the command string

    const bodyAndRest = afterMatch.substring(newlineIdx + 1);
    const closingPattern = new RegExp(`^${delimiter}\\s*$`, 'm');
    const closingMatch = closingPattern.exec(bodyAndRest);
    const body = closingMatch ? bodyAndRest.substring(0, closingMatch.index) : bodyAndRest;

    // Check the heredoc body for injection patterns
    const injectionPatterns = [
      /\$\(/, // command substitution
      /`[^`]+`/, // backtick command substitution
      /\$\{.*[^}]*\}/, // parameter expansion with manipulation
    ];

    for (const pattern of injectionPatterns) {
      if (pattern.test(body)) {
        return {
          allowed: false,
          reason: 'Obfuscation pattern detected: Unquoted heredoc with command substitution in body',
        };
      }
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Validator 7: Brace Expansion Detection
// ---------------------------------------------------------------------------

/**
 * Detect brace expansion patterns ({a,b} or {1..N}) in unquoted context
 * that target suspicious paths or combine with dangerous commands.
 */
export function checkBraceExpansion(command: string, states: QuoteContext[]): SafetyCheckResult {
  const unquoted = getUnquotedText(command, states);

  // Find {x,y} patterns in unquoted text. Only flag when combined with
  // destructive commands or when referencing sensitive system paths.
  // Benign patterns like `diff {old,new}/config.ts` should pass.
  const commaExpansion = /\{[^}]*,[^}]*\}/g;
  let match: RegExpExecArray | null;

  // Extract leading command for context-aware decisions
  const firstToken = unquoted.trim().split(/\s+/)[0] ?? '';
  const destructiveCommands = ['rm', 'chmod', 'chown', 'mv', 'rmdir', 'dd', 'shred'];

  while ((match = commaExpansion.exec(unquoted)) !== null) {
    const content = match[0];
    // Flag if expansion references sensitive paths
    if (/\betc\b|passwd|shadow|authorized_keys|\bssh\b|\bproc\b|\bsys\b/.test(content)) {
      return {
        allowed: false,
        reason: 'Obfuscation pattern detected: Brace expansion referencing sensitive paths',
      };
    }
    // Flag if any element starts with absolute path AND command is destructive
    if (/\{\/|,\s*\//.test(content) && destructiveCommands.includes(firstToken.toLowerCase())) {
      return {
        allowed: false,
        reason: 'Obfuscation pattern detected: Brace expansion with absolute paths in destructive command',
      };
    }
  }

  // Check for range expansion {N..M} combined with dangerous commands.
  // Look at the first token of the overall command to determine context.
  const rangeExpansion = /\{[^}]*\.\.[^}]*\}/g;
  if (rangeExpansion.test(unquoted)) {
    // Extract the leading command name from the unquoted text
    const firstToken = unquoted.trim().split(/\s+/)[0] ?? '';
    const destructiveCommands = ['rm', 'chmod', 'chown', 'mv', 'cp'];
    if (destructiveCommands.includes(firstToken.toLowerCase())) {
      return {
        allowed: false,
        reason: 'Obfuscation pattern detected: Brace range expansion with destructive command',
      };
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Validator 8: Enhanced Escaped Character Detection
// ---------------------------------------------------------------------------

/**
 * Detect escape chains and printf hex/octal patterns that can hide dangerous
 * commands from string-level pattern matching.
 */
export function checkEnhancedEscapes(command: string, states: QuoteContext[]): SafetyCheckResult {
  // Detect double-backslash before shell operators in unquoted context.
  // In "echo hello\\;rm", the state machine marks both backslashes as escaped
  // (the first escapes the second), leaving ";" as unquoted (none). We look
  // for an escaped pair where the raw characters are both backslashes, followed
  // immediately by an unquoted shell operator.
  const shellOps = new Set([';', '&', '|']);
  for (let i = 0; i + 2 < command.length; i++) {
    if (
      states[i] === 'escaped' &&
      states[i + 1] === 'escaped' &&
      command[i] === '\\' &&
      command[i + 1] === '\\' &&
      states[i + 2] === 'none' &&
      shellOps.has(command[i + 2]!)
    ) {
      return {
        allowed: false,
        reason: 'Obfuscation pattern detected: Double-escaped shell operator (live operator hidden behind escape chain)',
      };
    }
  }

  // Detect printf with hex/octal that spells dangerous commands.
  // We look for printf calls with multiple escape sequences.
  const printfMatch = command.match(/\bprintf\s+(['"])((?:\\x[0-9a-fA-F]{2}|\\[0-7]{3}){3,})\1/);
  if (printfMatch) {
    return {
      allowed: false,
      reason: 'Obfuscation pattern detected: printf with encoded character sequences',
    };
  }

  // Also catch printf with %b and hex/octal in a variable
  if (/\bprintf\s+['"]?%b['"]?\s+.*(?:\\x[0-9a-fA-F]{2}|\\[0-7]{3}){3,}/.test(command)) {
    return {
      allowed: false,
      reason: 'Obfuscation pattern detected: printf %b with encoded character sequences',
    };
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Main obfuscation check
// ---------------------------------------------------------------------------

/**
 * Check a command for obfuscation and injection patterns.
 */
export function checkObfuscation(command: string, options?: { parsedInFull?: boolean }): SafetyCheckResult {
  // With the whole command parsed, the path checks and the floor work from the
  // parser's reading, so only the guards against hidden content still apply:
  // encoded payloads, invisible characters, and reads of process secrets.
  const parsedInFull = options?.parsedInFull === true;

  // Strip invisible characters first
  const cleaned = stripInvisibleChars(command);

  // Check if the cleaned command differs significantly (invisible chars were present)
  if (cleaned.length < command.length) {
    return {
      allowed: false,
      reason: 'Command contains invisible Unicode characters that may be used for obfuscation.',
    };
  }

  // Length check. The parser applies its own limit, which does not count heredoc bodies.
  if (!parsedInFull && command.length > 10000) {
    return {
      allowed: false,
      reason: 'Command exceeds maximum length (10,000 characters).',
    };
  }

  // Check download-and-execute pattern (curl | bash)
  const hasPipeToShell = /\|\s*(ba)?sh\b/i.test(command) || /\|\s*\bsh\b/.test(command);
  if (hasPipeToShell && /(curl|wget)\s+/i.test(command)) {
    const urls = extractUrls(command);
    if (urls.length === 1 && isSafeDownloadUrl(urls[0]!)) {
      // Safe URL, allow
    } else {
      return {
        allowed: false,
        reason: 'Download-and-execute pattern detected (curl/wget piped to shell). This requires explicit approval.',
      };
    }
  }

  // Platform-specific patterns
  const patterns = process.platform === 'win32'
    ? PS_OBFUSCATION_PATTERNS
    : UNIX_OBFUSCATION_PATTERNS;

  // Quote-stripped version for patterns where matches inside quoted strings
  // are benign (e.g., backslash-escaped operators in grep regex patterns).
  const quoteStates = analyzeQuoteState(command);

  for (const { pattern, description, quoteAware, splitterGuard } of patterns) {
    if (parsedInFull && splitterGuard) continue;
    // Quote-aware patterns only match against unquoted portions of the command.
    // e.g., "echo test\;rm -rf /" is obfuscation (unquoted), but
    // "grep 'foo\|bar'" is legitimate grep regex (inside quotes).
    const matches = quoteAware ? matchesUnquotedOperator(pattern, command, quoteStates) : pattern.test(command);
    if (matches) {
      return {
        allowed: false,
        reason: `Obfuscation pattern detected: ${description}`,
      };
    }
  }

  // --- Enhanced validators (quote-state-machine-powered) ---

  // Validator 2: Enhanced IFS injection (quote-aware)
  if (!parsedInFull) {
    const ifsResult = checkIfsInjection(command, quoteStates);
    if (!ifsResult.allowed) return ifsResult;
  }

  // Validator 3: Enhanced proc/sys access (quote-aware)
  const procResult = checkProcSysAccess(command, quoteStates);
  if (!procResult.allowed) return procResult;

  // Validator 4: jq system() blocking
  const jqResult = checkJqAbuse(command);
  if (!jqResult.allowed) return jqResult;

  // Validator 5: ANSI-C quoting detection
  const ansiCResult = checkAnsiCQuoting(command);
  if (!ansiCResult.allowed) return ansiCResult;

  // Validator 6: Enhanced heredoc validation
  if (!parsedInFull) {
    const heredocResult = checkHeredocInjection(command);
    if (!heredocResult.allowed) return heredocResult;
  }

  // Validator 7: Brace expansion detection
  if (!parsedInFull) {
    const braceResult = checkBraceExpansion(command, quoteStates);
    if (!braceResult.allowed) return braceResult;
  }

  // Validator 8: Enhanced escaped character detection
  const escapeResult = checkEnhancedEscapes(command, quoteStates);
  if (!escapeResult.allowed) return escapeResult;

  return { allowed: true };
}
