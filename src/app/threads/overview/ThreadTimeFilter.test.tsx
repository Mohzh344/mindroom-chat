// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThreadTimeFilter } from './ThreadTimeFilter';
import type { ThreadTimeFilter as TimeFilter } from '../../event-store/threads/roomThreadOverviewModel';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);

const setup = (value?: TimeFilter) => {
  const onChange = vi.fn();
  render(
    <>
      <ThreadTimeFilter value={value} onChange={onChange} />
      <button type="button">Outside</button>
    </>
  );
  const trigger = screen.getByRole('button', { name: /^Time/ });
  const open = () => {
    fireEvent.click(trigger);
    return screen.getByRole('dialog');
  };
  return { onChange, trigger, open };
};

it.each<[string, TimeFilter | undefined]>([
  ['Any time', undefined],
  ['Today (24h)', { kind: 'within', days: 1 }],
  ['Last 3 days', { kind: 'within', days: 3 }],
  ['Last 7 days', { kind: 'within', days: 7 }],
  ['Last 30 days', { kind: 'within', days: 30 }],
  ['Older than 7 days', { kind: 'olderThan', days: 7 }],
])('selects %s and restores trigger focus', (label, expected) => {
  const { trigger, onChange, open } = setup();
  expect(trigger.dataset.timeFilterButton).toBe('true');
  const panel = open();
  expect(panel.hasAttribute('data-owns-focus')).toBe(true);
  fireEvent.click(within(panel).getByRole('button', { name: label }));
  expect(onChange).toHaveBeenCalledWith(expected);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('opens with ArrowDown, wraps through the options, and closes on Escape or leaving the group', () => {
  const { trigger } = setup({ kind: 'olderThan', days: 7 });
  expect(trigger.textContent).toBe('>7d');
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const selected = screen.getByRole('button', { name: 'Older than 7 days', pressed: true });
  expect(document.activeElement).toBe(selected);
  fireEvent.keyDown(selected, { key: 'ArrowDown' });
  const input = screen.getByRole('spinbutton', { name: 'Custom days' });
  expect(document.activeElement).toBe(input);
  expect(fireEvent.keyDown(input, { key: 'ArrowUp' })).toBe(true);
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  const outside = screen.getByRole('button', { name: 'Outside' });
  act(() => outside.focus());
  expect(document.activeElement).toBe(outside);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('validates custom days and submits an inclusive window', () => {
  const { open, onChange } = setup();
  const panel = open();
  const input = within(panel).getByRole('spinbutton', { name: 'Custom days' });
  const apply = within(panel).getByRole('button', { name: 'Apply' });
  fireEvent.change(input, { target: { value: '3651' } });
  fireEvent.click(apply);
  expect(within(panel).getByRole('alert').textContent).toContain('3650');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '45' } });
  fireEvent.submit(input.closest('form')!);
  expect(onChange).toHaveBeenCalledWith({ kind: 'within', days: 45 });
});
