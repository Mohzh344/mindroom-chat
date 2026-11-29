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
