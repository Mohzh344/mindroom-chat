import { describe, expect, it } from 'vitest';
import { TRIGGER_HEALTH_KEY, readTriggerHealth } from './triggerHealth';

const failed = { status: 'failed', trigger_id: '  daily-check  ' };
const notice = (health: unknown) => ({ msgtype: 'm.notice', [TRIGGER_HEALTH_KEY]: health });

describe('readTriggerHealth', () => {
  it('trims the structured fields and preserves the plain body', () => {
    expect(
      readTriggerHealth({
        ...notice({ ...failed, error_code: '  timeout ', detail: ' Timed out.\n ' }),
        body: '  Fallback text.  ',
      })
    ).toEqual({
      status: 'failed',
      triggerId: 'daily-check',
      errorCode: 'timeout',
      detail: 'Timed out.',
      rawBody: '  Fallback text.  ',
    });
  });

  it('omits blank or invalid optional fields on recovery', () => {
    expect(
      readTriggerHealth({
        ...notice({ status: 'recovered', trigger_id: 'daily-check', error_code: 42, detail: '  ' }),
        body: [],
      })
    ).toEqual({ status: 'recovered', triggerId: 'daily-check', rawBody: '' });
  });

  it('rejects malformed metadata', () => {
    for (const health of [
      undefined,
      null,
      'failed',
      [],
      {},
      { ...failed, status: 'running' },
      { ...failed, trigger_id: '  ' },
      { ...failed, trigger_id: 42 },
    ]) {
      expect(readTriggerHealth(notice(health))).toBeNull();
    }
  });

  it('only accepts notices and long-text files', () => {
    const file = { ...notice(failed), msgtype: 'm.file', url: 'mxc://example.org/report' };
    expect(readTriggerHealth({ ...notice(failed), msgtype: 'm.text' })).toBeNull();
    expect(readTriggerHealth(file)).toBeNull();
    expect(
      readTriggerHealth({
        ...file,
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      })
    ).toMatchObject({ status: 'failed', triggerId: 'daily-check' });
  });
});
