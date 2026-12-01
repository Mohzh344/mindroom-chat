// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { usePhoneHeaderSlots } from './phoneHeaderActions';

it('mounts an active header at its previous slot count, then checks the real width', () => {
  const commits = vi.fn();
  function Header() {
    const { headerRef, mandatoryTailRef, slots } = usePhoneHeaderSlots(true);
    commits(slots);
    return (
      <header ref={headerRef}>
        <div ref={mandatoryTailRef}>
          <button data-room-more-options />
        </div>
      </header>
    );
  }
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(270);
  const measure = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 0, 40, 40));
  try {
    render(<Header />).unmount();
    expect(commits).toHaveBeenLastCalledWith(2);
    commits.mockClear();
    width.mockReturnValue(360);
    render(<Header />).unmount();
    expect(commits.mock.calls).toEqual([[2], [3]]);
  } finally {
    width.mockRestore();
    measure.mockRestore();
  }
});

it('reuses matching geometry across mounts and passive activation, but not different actions or font scale', () => {
  function Header({ passive, signature }: { passive?: boolean; signature: string }) {
    const { headerRef, mandatoryTailRef } = usePhoneHeaderSlots(true, passive, signature);
    return (
      <header ref={headerRef}>
        <div ref={mandatoryTailRef}>
          <button data-room-more-options />
        </div>
      </header>
    );
  }
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
  const boxWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(40);
  const measure = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 0, 40, 40));
  try {
    render(<Header signature="base" />).unmount();
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    render(<Header signature="base" />).unmount();
    const parked = render(<Header passive signature="base" />);
    parked.rerender(<Header signature="base" />);
    expect(measure).not.toHaveBeenCalled();
    parked.rerender(<Header signature="new-action" />);
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    boxWidth.mockReturnValue(50);
    parked.rerender(<Header passive signature="new-action" />);
    parked.rerender(<Header signature="new-action" />);
    expect(measure).toHaveBeenCalled();
    parked.unmount();
  } finally {
    width.mockRestore();
    boxWidth.mockRestore();
    measure.mockRestore();
  }
});

it('remeasures after app zoom changes between mounts even when rounded widths match', () => {
  function Header() {
    const { headerRef, mandatoryTailRef, slots } = usePhoneHeaderSlots(true);
    return (
      <header ref={headerRef}>
        <div ref={mandatoryTailRef}>
          <button data-room-more-options />
        </div>
        <output>{slots}</output>
      </header>
    );
  }
  const root = document.documentElement;
  const originalSize = root.style.fontSize;
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(280);
  const rounded = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(40);
  const bounds = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(0, 0, root.style.fontSize === '16px' ? 40 : 40.25, 40));
  try {
    root.style.fontSize = '16px';
    const before = render(<Header />);
    expect(before.getByRole('status').textContent).toBe('3');
    before.unmount();

    root.style.fontSize = '16.1px';
    const after = render(<Header />);
    expect(after.getByRole('status').textContent).toBe('2');
  } finally {
    root.style.fontSize = originalSize;
    width.mockRestore();
    rounded.mockRestore();
    bounds.mockRestore();
  }
});
