import React from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { VOICE_WAVEFORM_BAR_COUNT } from '../../../lib/audioWaveform';
import { VoiceWaveform } from './VoiceWaveform';

vi.mock('./VoiceWaveform.css', () => ({
  Bar: 'Bar',
  BarActive: 'BarActive',
  BarCompact: 'BarCompact',
  BarCompactUnrecorded: 'BarCompactUnrecorded',
  CompactLine: 'CompactLine',
  Svg: 'Svg',
  SvgCompact: 'SvgCompact',
  Waveform: 'Waveform',
  WaveformCompact: 'WaveformCompact',
  WaveformDimmed: 'WaveformDimmed',
  WaveformSeek: 'WaveformSeek',
  SeekInput: 'SeekInput',
}));

describe('VoiceWaveform', () => {
  it('renders normalized SVG bars with active progress bars', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(VoiceWaveform, {
          waveform: [0, 512, 1024],
          progress: 0.5,
        })
      );
    });

    const rects = renderer.root.findAllByType('rect');
    const [svg, fill] = renderer.root.findAllByType('svg');
    const container = renderer.root.findByType('div');
    const svgWidth = Number(svg!.props.viewBox.split(' ')[2]);

    // The base bars, then the same bars in the active color inside the played fill.
    expect(rects).toHaveLength(2 * VOICE_WAVEFORM_BAR_COUNT);
    expect(
      rects.slice(0, VOICE_WAVEFORM_BAR_COUNT).every((rect) => rect.props.className === 'Bar')
    ).toBe(true);
    expect(
      rects.slice(VOICE_WAVEFORM_BAR_COUNT).every((rect) => rect.props.className === 'BarActive')
    ).toBe(true);
    // Cut at the exact position, not rounded to a whole bar.
    expect(fill!.props.width).toBe(svgWidth / 2);
    expect(fill!.props.height).toBe(32);
    expect(container.props.className).toBe('Waveform');
    expect(svg!.props.className).toBe('Svg');
    expect(svg!.props.preserveAspectRatio).toBe('none');
    expect(svg!.props.width).toBeUndefined();
    expect(svg!.props.height).toBeUndefined();

    renderer.unmount();
  });

  it('maps native slider scrubbing and keyboard input to seek progress', () => {
    const onSeekProgress = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(VoiceWaveform, {
          waveform: [100, 200],
          progress: 0.5,
          onSeekProgress,
        })
      );
    });

    const button = renderer.root.findByType('input');
    expect(button.props.type).toBe('range');
    expect(button.props.value).toBe(50);
    expect(button.props['aria-valuetext']).toBe('50%');

    act(() => {
      button.props.onChange({ currentTarget: { value: '25' } });
    });
    act(() => {
      button.props.onKeyDown({
        key: 'ArrowRight',
        preventDefault: vi.fn(),
      });
    });
    act(() => {
      button.props.onKeyDown({
        key: 'Home',
        preventDefault: vi.fn(),
      });
    });

    expect(onSeekProgress).toHaveBeenNthCalledWith(1, 0.25);
    expect(onSeekProgress).toHaveBeenNthCalledWith(2, 0.55);
    expect(onSeekProgress).toHaveBeenNthCalledWith(3, 0);

    renderer.unmount();
  });

  it('right-anchors compact recording bars without resampling them to Matrix width', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(VoiceWaveform, {
          waveform: Array.from({ length: 96 }, (_value, index) => index),
          compact: true,
        })
      );
    });

    const container = renderer.root.findByType('div');
    const svg = renderer.root.findByType('svg');
    const rects = renderer.root.findAllByType('rect');

    expect(container.props.className).toContain('WaveformCompact');
    expect(svg.props.className).toContain('SvgCompact');
    expect(rects).toHaveLength(96);
    // One width whatever the bar count, with the last bar at its right end.
    expect(svg.props.viewBox).toBe('0 0 6143 32');
    expect(svg.props.width).toBe(6143);
    expect(rects[95]!.props.x + rects[95]!.props.width).toBe(6143);
    expect(rects[95]!.props.x - rects[94]!.props.x).toBe(3);
    expect(svg.props.height).toBe(32);
    expect(svg.props.preserveAspectRatio).toBe('none');
    // Antialiased, so the bars glide by fractions of a pixel (see useLiveGlide).
    expect(svg.props.shapeRendering).toBeUndefined();

    renderer.unmount();
  });

  it.each([{ waveform: undefined }, { waveform: [] }])(
    'renders a full dotted line before any compact recording samples ($waveform)',
    ({ waveform }) => {
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(React.createElement(VoiceWaveform, { waveform, compact: true }));
      });

      const rects = renderer.root.findAllByType('rect');
      expect(rects).toHaveLength(VOICE_WAVEFORM_BAR_COUNT);
      rects.forEach((rect) => {
        expect(rect.props.className).toContain('BarCompactUnrecorded');
        expect(rect.props.height).toBe(3);
      });
      expect(renderer.root.findByType('line').props.x2).toBeGreaterThanOrEqual(
        renderer.root.findByType('svg').props.width
      );

      renderer.unmount();
    }
  );

  it('left-pads early compact recording samples with visible silence bars', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(VoiceWaveform, {
          waveform: [0, 512],
          compact: true,
        })
      );
    });

    const svg = renderer.root.findByType('svg');
    const rects = renderer.root.findAllByType('rect');

    expect(rects).toHaveLength(VOICE_WAVEFORM_BAR_COUNT);
    expect(svg.props.viewBox).toBe('0 0 6143 32');
    expect(rects.slice(0, -1).every((rect) => rect.props.height === 3)).toBe(true);
    expect(rects[0]!.props.className).toContain('BarCompact');
    expect(rects[0]!.props.className).toContain('BarCompactUnrecorded');
    expect(rects[45]!.props.className).toContain('BarCompactUnrecorded');
    expect(rects[46]!.props.className).not.toContain('BarCompactUnrecorded');
    expect(rects[47]!.props.height).toBeCloseTo(19.109);
    expect(rects[47]!.props.y).toBeCloseTo(6.445);

    renderer.unmount();
  });

  it('keeps quiet compact recording samples restrained while preserving the peak cap', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(VoiceWaveform, {
          waveform: [64, 256, 1024],
          compact: true,
        })
      );
    });

    const rects = renderer.root.findAllByType('rect');

    expect(rects[45]!.props.height).toBe(3);
    expect(rects[46]!.props.height).toBeCloseTo(8.798);
    expect(rects[47]!.props.height).toBe(32);
    expect(rects[47]!.props.y).toBe(0);

    renderer.unmount();
  });

  it.each([
    { waveform: [512], firstBarHeight: 16 },
    { waveform: undefined, firstBarHeight: 6.875 },
  ])(
    'keeps non-compact playback waveform amplitude unchanged ($waveform)',
    ({ waveform, firstBarHeight }) => {
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(React.createElement(VoiceWaveform, { waveform }));
      });

      const rects = renderer.root.findAllByType('rect');

      expect(rects).toHaveLength(2 * VOICE_WAVEFORM_BAR_COUNT);
      expect(rects[0]!.props.height).toBe(firstBarHeight);
      expect(rects[0]!.props.className).not.toContain('BarCompact');

      renderer.unmount();
    }
  );
});
