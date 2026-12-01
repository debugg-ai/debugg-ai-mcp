/**
 * Interactive-session steps -> executor commands. Pure: no browser, no network.
 * The agent speaks in friendly actions; the executor contract (services/localExecutor/ops.ts)
 * speaks ops. A step addresses an element by `ref` (from the server's last perceive) or `selector`.
 */
export const STEP_ACTIONS = ['navigate', 'click', 'dblclick', 'type', 'fill', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll', 'wait_for', 'screenshot', 'evaluate', 'back', 'reload'] as const;
export type StepAction = typeof STEP_ACTIONS[number];

export interface Step {
  action: StepAction;
  ref?: string;
  selector?: string;
  /** navigate: URL. */
  url?: string;
  /** type/fill: text ({{cred:label}} placeholders are substituted locally). press: key. */
  text?: string;
  key?: string;
  /** select: option value or label. */
  value?: string;
  /** scroll: direction + pixels. */
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  /** wait_for: text visible, URL containing, or fixed ms. */
  forText?: string;
  forUrl?: string;
  ms?: number;
  /** evaluate: JS expression. */
  expression?: string;
  fullPage?: boolean;
}

export interface ServerStep { op: string; target?: { ref?: string; selector?: string }; args?: Record<string, unknown> }

const NEEDS_TARGET: StepAction[] = ['click', 'dblclick', 'type', 'fill', 'select', 'check', 'uncheck', 'hover'];

export class StepError extends Error {}

export function toServerStep(s: Step): ServerStep {
  const target = s.ref || s.selector ? { ...(s.ref ? { ref: s.ref } : {}), ...(s.selector ? { selector: s.selector } : {}) } : undefined;
  if (NEEDS_TARGET.includes(s.action) && !target) throw new StepError(`${s.action} needs ref or selector.`);
  switch (s.action) {
    case 'navigate':
      if (!s.url) throw new StepError('navigate needs url.');
      return { op: 'goto', args: { url: s.url } };
    case 'click': case 'dblclick': case 'check': case 'uncheck': case 'hover':
      return { op: s.action, target };
    case 'type': case 'fill':
    {
      const typed = s.text ?? s.value; // `value` accepted as an alias: select uses it and callers guess it
      if (typed === undefined) throw new StepError(`${s.action} needs text.`);
      // fill sets the value; type sends real keystrokes (pages that listen to key events, masked inputs).
      return s.action === 'type' ? { op: 'type', target, args: { text: typed } } : { op: 'fill', target, args: { value: typed } };
    }
    case 'press':
      if (!s.key) throw new StepError('press needs key.');
      return { op: 'press', ...(target ? { target } : {}), args: { key: s.key } };
    case 'select':
      if (s.value === undefined) throw new StepError('select needs value.');
      return { op: 'select_option', target, args: { value: s.value } };
    case 'scroll':
    {
      // The executor contract scrolls by dx/dy pixels (not direction/amount).
      const n = s.amount ?? 600;
      const dir = s.direction ?? 'down';
      return { op: 'scroll', ...(target ? { target } : {}), args: { dx: dir === 'right' ? n : dir === 'left' ? -n : 0, dy: dir === 'down' ? n : dir === 'up' ? -n : 0 } };
    }
    case 'wait_for':
      if (s.forText) return { op: 'wait_for_function', args: { expression: `document.body && document.body.innerText.includes(${JSON.stringify(s.forText)})` } };
      if (s.forUrl) return { op: 'wait_for_function', args: { expression: `location.href.includes(${JSON.stringify(s.forUrl)})` } };
      if (target) return { op: 'wait_for_selector', target };
      if (s.ms) return { op: 'wait_for_function', args: { expression: `new Promise(r => setTimeout(() => r(true), ${Math.min(Math.max(Number(s.ms), 0), 10000)}))` } };
      throw new StepError('wait_for needs forText, forUrl, ref/selector or ms.');
    case 'screenshot':
      return { op: 'screenshot', args: { full_page: !!s.fullPage } };
    case 'evaluate':
      if (!s.expression) throw new StepError('evaluate needs expression.');
      return { op: 'evaluate', args: { expression: s.expression } };
    case 'back': return { op: 'back' };
    case 'reload': return { op: 'reload' };
  }
}

export function toServerSteps(steps: Step[]): ServerStep[] { return steps.map(toServerStep); }
