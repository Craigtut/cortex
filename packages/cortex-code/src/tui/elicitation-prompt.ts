import {
  Box,
  Input,
  Key,
  SelectList,
  Spacer,
  Text,
  getKeybindings,
  matchesKey,
  type Component,
  type SelectItem,
} from '@earendil-works/pi-tui';
import type { McpElicitationRequest, McpElicitationResult } from '@animus-labs/cortex';
import { colors, selectListTheme } from './theme.js';
import { sanitizeTerminalLine, sanitizeTerminalText } from './renderers/sanitize-terminal.js';
import {
  checkSelection,
  describeConstraints,
  fieldsFromSchema,
  formatValue,
  parseTypedValue,
  type ElicitationField,
  type ElicitationValue,
} from '../mcp/elicitation-form.js';

type ElicitationCallback = (result: McpElicitationResult) => void;

type Step = { kind: 'intro' } | { kind: 'field'; index: number } | { kind: 'review' } | { kind: 'url' };

const SKIP = 'skip';

/** One unpadded row of text: a form has too many rows for the default padding. */
const line = (text: string): Text => new Text(text, 1, 0);

/**
 * Inline prompt for an MCP elicitation: a server asking the user for input
 * mid tool call. Lives in the prompt region like the permission prompts and
 * takes the editor's keystrokes until it settles.
 *
 * Form mode walks the fields one at a time (intro, each field, review), so
 * every field gets the full width and its own validation message. URL mode
 * shows the host and the full URL and only reports consent: opening the
 * browser is the caller's job, after an accept. Esc cancels at any step.
 *
 * Everything shown comes from the server, so it is sanitized before it
 * reaches the terminal.
 */
export class ElicitationPromptComponent implements Component {
  private readonly box = new Box(1, 0);
  private readonly fields: ElicitationField[];
  private readonly answers = new Map<string, ElicitationValue | undefined>();
  private step: Step;
  private resolved = false;
  private error: string | null = null;
  private list: SelectList | null = null;
  private input: Input | null = null;
  private multi: { cursor: number; chosen: Set<string> } | null = null;

  constructor(
    private readonly request: McpElicitationRequest,
    private readonly callback: ElicitationCallback,
  ) {
    if (request.mode === 'url') {
      this.fields = [];
      this.step = { kind: 'url' };
    } else {
      this.fields = fieldsFromSchema(request.requestedSchema).fields;
      this.step = this.fields.length > 0 ? { kind: 'intro' } : { kind: 'review' };
    }
    this.build();
  }

  handleInput(data: string): void {
    if (this.resolved) return;
    if (this.input) {
      this.input.handleInput(data);
    } else if (this.multi) {
      this.handleMultiInput(data);
    } else {
      this.list?.handleInput(data);
    }
  }

  invalidate(): void {
    this.box.invalidate();
  }

  render(width: number): readonly string[] {
    return this.box.render(width);
  }

  private finish(result: McpElicitationResult): void {
    if (this.resolved) return;
    this.resolved = true;
    this.callback(result);
  }

  private cancel = (): void => this.finish({ action: 'cancel' });

  private goTo(step: Step): void {
    this.step = step;
    this.error = null;
    this.build();
  }

  private next(): void {
    if (this.step.kind !== 'field') return;
    const index = this.step.index + 1;
    this.goTo(index < this.fields.length ? { kind: 'field', index } : { kind: 'review' });
  }

  private build(): void {
    this.box.clear();
    this.list = null;
    this.input = null;
    this.multi = null;

    const server = sanitizeTerminalLine(this.request.serverName);
    const title = this.request.mode === 'url' ? 'MCP Browser Request' : 'MCP Input Request';
    this.box.addChild(line(colors.primaryMuted(`\u2500\u2500\u2500 ${title} ` + '\u2500'.repeat(40))));
    this.box.addChild(line(colors.bold(
      this.request.mode === 'url'
        ? `MCP server "${server}" wants you to open a page in your browser`
        : `MCP server "${server}" is asking for input`,
    )));
    const message = sanitizeTerminalText(this.request.message).trim();
    if (message) this.box.addChild(line(message));
    this.box.addChild(new Spacer(1));

    switch (this.step.kind) {
      case 'url': return this.buildUrl();
      case 'intro': return this.buildIntro();
      case 'review': return this.buildReview();
      case 'field': return this.buildField(this.fields[this.step.index]!);
    }
  }

  private buildUrl(): void {
    if (this.request.mode !== 'url') return;
    let host: string;
    try {
      host = new URL(this.request.url).host || this.request.url;
    } catch {
      host = this.request.url;
    }
    this.box.addChild(line(`Host: ${colors.accent(colors.bold(sanitizeTerminalLine(host)))}`));
    this.box.addChild(line(`URL:  ${sanitizeTerminalLine(this.request.url)}`));
    this.box.addChild(new Spacer(1));
    this.addList([
      { value: 'open', label: 'Open in browser' },
      { value: 'decline', label: 'Decline' },
    ], (item) => this.finish(item.value === 'open' ? { action: 'accept' } : { action: 'decline' }));
    this.addHint('Nothing is opened unless you choose it · Esc to cancel');
  }

  private buildIntro(): void {
    const count = this.fields.length;
    this.addList([
      { value: 'answer', label: `Answer (${count} ${count === 1 ? 'question' : 'questions'})` },
      { value: 'decline', label: 'Decline' },
    ], (item) => {
      if (item.value === 'answer') this.goTo({ kind: 'field', index: 0 });
      else this.finish({ action: 'decline' });
    });
    this.addHint('Esc to cancel');
  }

  private buildReview(): void {
    for (const field of this.fields) {
      const value = formatValue(field, this.answers.get(field.name));
      this.box.addChild(line(`${colors.muted(sanitizeTerminalLine(field.title) + ':')} ${sanitizeTerminalLine(value)}`));
    }
    if (this.fields.length > 0) this.box.addChild(new Spacer(1));
    const items: SelectItem[] = [{ value: 'submit', label: 'Submit' }];
    if (this.fields.length > 0) items.push({ value: 'restart', label: 'Start over' });
    items.push({ value: 'decline', label: 'Decline' });
    this.addList(items, (item) => {
      if (item.value === 'submit') this.finish({ action: 'accept', content: this.content() });
      else if (item.value === 'restart') this.goTo({ kind: 'field', index: 0 });
      else this.finish({ action: 'decline' });
    });
    this.addHint('Esc to cancel');
  }

  private buildField(field: ElicitationField): void {
    const index = this.step.kind === 'field' ? this.step.index : 0;
    const label = sanitizeTerminalLine(field.title) + (field.required ? colors.accent(' *') : '');
    this.box.addChild(line(`${colors.bold(label)} ${colors.muted(`(${index + 1}/${this.fields.length})`)}`));
    if (field.description) this.box.addChild(line(colors.muted(sanitizeTerminalText(field.description).trim())));
    const constraints = describeConstraints(field);
    if (constraints) this.box.addChild(line(colors.muted(constraints)));

    const previous = this.answers.has(field.name) ? this.answers.get(field.name) : field.default;
    switch (field.kind) {
      case 'text':
      case 'number': {
        const input = new Input({ prompt: colors.primary('\u203a ') });
        if (previous !== undefined) input.setValue(String(previous));
        input.onSubmit = (raw) => {
          const parsed = parseTypedValue(field, raw);
          if (!parsed.ok) return this.showError(parsed.error);
          this.answers.set(field.name, parsed.value);
          this.next();
        };
        input.onEscape = this.cancel;
        this.input = input;
        this.box.addChild(input);
        break;
      }
      case 'boolean': {
        const items: SelectItem[] = [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }];
        if (!field.required) items.push({ value: SKIP, label: 'Leave empty' });
        const selected = previous === false ? 1 : previous === undefined && this.answers.has(field.name) && !field.required ? 2 : 0;
        this.addList(items, (item) => {
          this.answers.set(field.name, item.value === SKIP ? undefined : item.value === 'yes');
          this.next();
        }, selected);
        break;
      }
      case 'select': {
        const items: SelectItem[] = field.options.map((o, i) => ({ value: `opt:${i}`, label: sanitizeTerminalLine(o.label) }));
        if (!field.required) items.push({ value: SKIP, label: 'Leave empty' });
        const at = field.options.findIndex(o => o.value === previous);
        this.addList(items, (item) => {
          this.answers.set(field.name, item.value === SKIP ? undefined : field.options[Number(item.value.slice(4))]!.value);
          this.next();
        }, at >= 0 ? at : 0);
        break;
      }
      case 'multiselect': {
        const chosen = new Set(Array.isArray(previous) ? previous : []);
        this.multi = { cursor: 0, chosen };
        this.box.addChild({
          render: () => this.renderMulti(field),
          invalidate: () => {},
        });
        break;
      }
    }
    if (this.error) this.box.addChild(line(colors.error(this.error)));
    this.addHint(field.kind === 'multiselect'
      ? 'Space to toggle · Enter to continue · Esc to cancel'
      : 'Enter to continue · Esc to cancel');
  }

  private renderMulti(field: Extract<ElicitationField, { kind: 'multiselect' }>): string[] {
    const multi = this.multi;
    if (!multi) return [];
    return field.options.map((option, i) => {
      const mark = multi.chosen.has(option.value) ? '[x]' : '[ ]';
      const line = `${mark} ${sanitizeTerminalLine(option.label)}`;
      return i === multi.cursor ? selectListTheme.selectedText(`\u2192 ${line}`) : `  ${line}`;
    });
  }

  private handleMultiInput(data: string): void {
    const multi = this.multi;
    if (!multi || this.step.kind !== 'field') return;
    const field = this.fields[this.step.index];
    if (field?.kind !== 'multiselect') return;
    const kb = getKeybindings();
    const count = field.options.length;
    if (kb.matches(data, 'tui.select.up')) {
      multi.cursor = (multi.cursor - 1 + count) % count;
    } else if (kb.matches(data, 'tui.select.down')) {
      multi.cursor = (multi.cursor + 1) % count;
    } else if (matchesKey(data, Key.space)) {
      const value = field.options[multi.cursor]!.value;
      if (multi.chosen.has(value)) multi.chosen.delete(value);
      else multi.chosen.add(value);
    } else if (kb.matches(data, 'tui.select.confirm')) {
      // Keep the server's option order, not the order they were ticked.
      const values = field.options.map(o => o.value).filter(v => multi.chosen.has(v));
      const parsed = checkSelection(field, values);
      if (!parsed.ok) return this.showError(parsed.error);
      this.answers.set(field.name, parsed.value);
      this.next();
    } else if (kb.matches(data, 'tui.select.cancel')) {
      this.cancel();
    }
  }

  private showError(error: string): void {
    this.error = error;
    // Rebuild in place, keeping what was typed or ticked.
    const typed = this.input?.getValue();
    const multi = this.multi;
    this.build();
    if (typed !== undefined) this.input?.setValue(typed);
    if (multi && this.multi) this.multi = multi;
  }

  private content(): Record<string, ElicitationValue> {
    const content: Record<string, ElicitationValue> = {};
    for (const field of this.fields) {
      const value = this.answers.get(field.name);
      if (value !== undefined) content[field.name] = value;
    }
    return content;
  }

  private addList(items: SelectItem[], onSelect: (item: SelectItem) => void, selected = 0): void {
    const list = new SelectList(items, items.length, selectListTheme);
    list.setSelectedIndex(selected);
    list.onSelect = (item) => { if (!this.resolved) onSelect(item); };
    list.onCancel = this.cancel;
    this.list = list;
    this.box.addChild(list);
  }

  private addHint(text: string): void {
    this.box.addChild(new Spacer(1));
    this.box.addChild(line(colors.muted(text)));
  }
}
