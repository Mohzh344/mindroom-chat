import { mockAdapter, removeAdapter, setAdapter } from '@vanilla-extract/css/adapter';
import { expect, it, vi } from 'vitest';

it('hides the scrollbar on inline math without removing horizontal scrolling', async () => {
  const appendCss = vi.fn<typeof mockAdapter.appendCss>();
  setAdapter({ ...mockAdapter, appendCss });
  try {
    const { MathInline } = await import('./matrixMath.css');
    const [rule] = appendCss.mock.calls.flatMap(([css]) =>
      css.type === 'local' && css.selector === MathInline ? [css.rule] : []
    );
    expect(rule).toMatchObject({ overflowX: 'auto', scrollbarWidth: 'none' });
  } finally {
    removeAdapter();
  }
});
