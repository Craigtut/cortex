import { describe, expect, it } from 'vitest';
import type { McpElicitationRequest, McpElicitationResult, McpFormElicitation } from '@animus-labs/cortex';
import { ElicitationPromptComponent } from '../../src/tui/elicitation-prompt.js';

const ENTER = '\r';
const ESC = '\x1b';
const DOWN = '\x1b[B';
const SPACE = ' ';

function form(properties: McpFormElicitation['requestedSchema']['properties'], required: string[] = [], message = 'Tell me more'): McpElicitationRequest {
  return {
    mode: 'form',
    serverName: 'github',
    message,
    requestedSchema: { type: 'object', properties, required },
    signal: new AbortController().signal,
  };
}

function prompt(request: McpElicitationRequest) {
  const results: McpElicitationResult[] = [];
  const component = new ElicitationPromptComponent(request, (result) => results.push(result));
  const type = (text: string) => { for (const ch of text) component.handleInput(ch); };
  const screen = () => component.render(100).join('\n');
  return { component, results, type, press: (key: string) => component.handleInput(key), screen };
}

describe('ElicitationPromptComponent: form mode', () => {
  it('names the server and shows the message', () => {
    const { screen } = prompt(form({ name: { type: 'string' } }));
    expect(screen()).toContain('MCP server "github" is asking for input');
    expect(screen()).toContain('Tell me more');
    expect(screen()).toContain('Answer (1 question)');
    expect(screen()).toContain('Decline');
  });

  it('walks every field type and accepts with typed content', () => {
    const p = prompt(form({
      name: { type: 'string', title: 'Name' },
      age: { type: 'integer', minimum: 0 },
      subscribe: { type: 'boolean' },
      color: { type: 'string', enum: ['red', 'green'] },
      tags: { type: 'array', items: { enum: ['a', 'b', 'c'] } },
    }, ['name', 'age', 'subscribe', 'color']));

    p.press(ENTER); // Answer
    expect(p.screen()).toContain('Name');
    p.type('Ada');
    p.press(ENTER);
    p.type('36');
    p.press(ENTER);
    p.press(DOWN); // No
    p.press(ENTER);
    p.press(DOWN); // green
    p.press(ENTER);
    p.press(SPACE); // a
    p.press(DOWN);
    p.press(DOWN);
    p.press(SPACE); // c
    p.press(ENTER);

    expect(p.screen()).toContain('Submit');
    expect(p.screen()).toContain('Ada');
    p.press(ENTER); // Submit
    expect(p.results).toEqual([{
      action: 'accept',
      content: { name: 'Ada', age: 36, subscribe: false, color: 'green', tags: ['a', 'c'] },
    }]);
  });

  it('keeps the user on a field until it validates, and says why', () => {
    const p = prompt(form({ age: { type: 'integer', minimum: 18 } }, ['age']));
    p.press(ENTER);
    p.press(ENTER);
    expect(p.screen()).toContain('This field is required.');
    p.type('12');
    p.press(ENTER);
    expect(p.screen()).toContain('Must be at least 18.');
    // What was typed survives the error.
    p.type('0');
    p.press(ENTER);
    expect(p.screen()).toContain('Submit');
    p.press(ENTER);
    expect(p.results).toEqual([{ action: 'accept', content: { age: 120 } }]);
  });

  it('prefills defaults and leaves empty optional fields out of the content', () => {
    const p = prompt(form({
      city: { type: 'string', default: 'Paris' },
      note: { type: 'string' },
      size: { type: 'string', enum: ['s', 'm', 'l'], default: 'm' },
    }));
    p.press(ENTER);
    p.press(ENTER); // keep Paris
    p.press(ENTER); // note left empty
    p.press(ENTER); // keep m
    p.press(ENTER); // Submit
    expect(p.results).toEqual([{ action: 'accept', content: { city: 'Paris', size: 'm' } }]);
  });

  it('declines from the first step and from the review', () => {
    const first = prompt(form({ name: { type: 'string' } }));
    first.press(DOWN);
    first.press(ENTER);
    expect(first.results).toEqual([{ action: 'decline' }]);

    const review = prompt(form({}));
    expect(review.screen()).toContain('Submit');
    review.press(DOWN);
    review.press(ENTER);
    expect(review.results).toEqual([{ action: 'decline' }]);
  });

  it('cancels on Esc from any step, once', () => {
    for (const steps of [[], [ENTER], [ENTER, 'x', ENTER]]) {
      const p = prompt(form({ name: { type: 'string' }, tags: { type: 'array', items: { enum: ['a'] } } }));
      for (const key of steps) p.press(key);
      p.press(ESC);
      p.press(ESC);
      expect(p.results).toEqual([{ action: 'cancel' }]);
    }
  });

  it('strips terminal escapes from everything the server sends', () => {
    const p = prompt({
      ...form({ f: { type: 'string', title: 'T\x1b]0;evil\x07itle', description: 'd\x1b[2Kesc' } }, [], 'hi\x1b[31m red\rover'),
      serverName: 'srv\x1b[1m',
    });
    p.press(ENTER);
    const out = p.screen();
    // (The input's own fake-cursor marker is the only BEL-terminated sequence.)
    expect(out).not.toContain('\x1b]0;');
    expect(out).not.toContain('evil\x07');
    expect(out).not.toContain('\r');
    expect(out).not.toContain('srv\x1b[1m');
    expect(out).not.toContain('\x1b[31m red');
    expect(out).not.toContain('\x1b[2K');
  });
});

describe('ElicitationPromptComponent: URL mode', () => {
  function urlRequest(url = 'https://auth.example.com/connect?flow=abc'): McpElicitationRequest {
    return {
      mode: 'url', serverName: 'payments', message: 'Sign in to continue', url, elicitationId: 'e1',
      signal: new AbortController().signal,
    };
  }

  it('shows the server, the message, the host and the full URL', () => {
    const { screen } = prompt(urlRequest());
    const out = screen();
    expect(out).toContain('MCP server "payments" wants you to open a page in your browser');
    expect(out).toContain('Sign in to continue');
    expect(out).toContain('auth.example.com');
    expect(out).toContain('https://auth.example.com/connect?flow=abc');
    expect(out).toContain('Open in browser');
  });

  it('accepts on "Open in browser", declines on "Decline", cancels on Esc', () => {
    const open = prompt(urlRequest());
    open.press(ENTER);
    expect(open.results).toEqual([{ action: 'accept' }]);

    const decline = prompt(urlRequest());
    decline.press(DOWN);
    decline.press(ENTER);
    expect(decline.results).toEqual([{ action: 'decline' }]);

    const cancel = prompt(urlRequest());
    cancel.press(ESC);
    expect(cancel.results).toEqual([{ action: 'cancel' }]);
  });
});
