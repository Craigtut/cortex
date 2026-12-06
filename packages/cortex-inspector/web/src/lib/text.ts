/** Text helpers for recorded content in the UI: markdown to plain text for previews. */

/** Markdown reduced to readable plain text, for clamped previews. Keeps code spans' text. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[a-z0-9_-]*\n?/gi, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
