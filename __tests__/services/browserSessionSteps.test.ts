import { describe, test, expect } from '@jest/globals';
import { toServerStep, StepError } from '../../services/browserSession/steps.js';

describe('browser session steps', () => {
  test('maps friendly actions to executor ops', () => {
    expect(toServerStep({ action: 'navigate', url: 'http://localhost:3000' })).toEqual({ op: 'goto', args: { url: 'http://localhost:3000' } });
    expect(toServerStep({ action: 'click', ref: 'e3' })).toEqual({ op: 'click', target: { ref: 'e3' } });
    expect(toServerStep({ action: 'fill', selector: '#pw', text: '{{cred:password}}' })).toEqual({ op: 'fill', target: { selector: '#pw' }, args: { value: '{{cred:password}}' } });
    // type sends real keystrokes (key events), unlike fill which sets the value: sites that listen to key events need it
    expect(toServerStep({ action: 'type', selector: '#q', text: 'abc' })).toEqual({ op: 'type', target: { selector: '#q' }, args: { text: 'abc' } });
    expect(toServerStep({ action: 'type', ref: 'e1', value: 'x' })).toEqual({ op: 'type', target: { ref: 'e1' }, args: { text: 'x' } });
    expect(toServerStep({ action: 'select', ref: 'e1', value: 'us' }).op).toBe('select_option');
    expect(toServerStep({ action: 'back' })).toEqual({ op: 'back' });
  });
  test('scroll maps to dx/dy pixels as the executor contract expects', () => {
    expect(toServerStep({ action: 'scroll', direction: 'down', amount: 200 })).toEqual({ op: 'scroll', args: { dx: 0, dy: 200 } });
    expect(toServerStep({ action: 'scroll', direction: 'up' })).toEqual({ op: 'scroll', args: { dx: 0, dy: -600 } });
    expect(toServerStep({ action: 'scroll', direction: 'left', amount: 50 })).toEqual({ op: 'scroll', args: { dx: -50, dy: 0 } });
  });
  test('wait_for variants', () => {
    expect(toServerStep({ action: 'wait_for', forText: 'Welcome' }).op).toBe('wait_for_function');
    expect(toServerStep({ action: 'wait_for', selector: '#x' })).toEqual({ op: 'wait_for_selector', target: { selector: '#x' } });
    expect(JSON.stringify(toServerStep({ action: 'wait_for', ms: 99999 }))).toContain('10000');
  });
  test('fill/type accept value as an alias for text (callers guess it, as select uses value)', () => {
    expect(toServerStep({ action: 'fill', ref: 'a0', value: 'x@y.z' })).toEqual({ op: 'fill', target: { ref: 'a0' }, args: { value: 'x@y.z' } });
    expect(toServerStep({ action: 'fill', ref: 'a0', text: 'a', value: 'b' }).args).toEqual({ value: 'a' });
    expect(() => toServerStep({ action: 'fill', ref: 'a0' })).toThrow(/text/);
  });
  test('rejects incomplete steps', () => {
    expect(() => toServerStep({ action: 'click' })).toThrow(StepError);
    expect(() => toServerStep({ action: 'navigate' })).toThrow(StepError);
    expect(() => toServerStep({ action: 'press' })).toThrow(StepError);
    expect(() => toServerStep({ action: 'wait_for' })).toThrow(StepError);
  });
});
