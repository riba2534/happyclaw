import { describe, expect, test } from 'vitest';

import {
  applyEscalationInput,
  DEFAULT_ESCALATION_LABEL,
  escalationAppliesToChat,
  escalationButtonLabel,
  parseEscalationEndpoint,
  parseStoredEscalation,
  publicEscalation,
  serializeEscalation,
  type EscalationSettings,
} from '../src/escalation-config.js';

const SECRET = 'a'.repeat(32);

function complete(overrides: Partial<EscalationSettings> = {}) {
  return {
    enabled: true,
    chatIds: ['oc_abc'],
    endpoint: 'https://example.com/hook',
    secret: SECRET,
    ...overrides,
  } satisfies EscalationSettings;
}

describe('escalation endpoint', () => {
  test('accepts https and normalizes', () => {
    expect(parseEscalationEndpoint(' https://example.com/a?b=1 ')).toEqual({
      ok: true,
      endpoint: 'https://example.com/a?b=1',
    });
  });

  test.each([
    ['http://example.com/hook', /https/],
    ['https://user:pw@example.com/hook', /用户名/],
    ['https://example.com/hook#frag', /片段/],
    ['ftp://example.com/hook', /https/],
    ['not a url', /URL/],
    ['', /不能为空/],
  ])('refuses %s', (raw, message) => {
    const result = parseEscalationEndpoint(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(message);
  });
});

describe('applyEscalationInput', () => {
  test('creates a complete configuration and trims fields', () => {
    const result = applyEscalationInput(null, {
      enabled: true,
      chatIds: [' oc_a ', 'oc_a', 'oc_b'],
      buttonLabel: '  升级  ',
      endpoint: 'https://example.com/hook',
      secret: SECRET,
    });
    expect(result).toEqual({
      ok: true,
      settings: {
        enabled: true,
        chatIds: ['oc_a', 'oc_b'],
        buttonLabel: '升级',
        endpoint: 'https://example.com/hook',
        secret: SECRET,
      },
    });
  });

  test('an omitted secret keeps the stored one', () => {
    const result = applyEscalationInput(complete(), { enabled: false });
    expect(result).toMatchObject({
      ok: true,
      settings: { enabled: false, secret: SECRET },
    });
  });

  test('enabling needs an endpoint and a secret', () => {
    expect(applyEscalationInput(null, { enabled: true })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Webhook'),
    });
    expect(
      applyEscalationInput(null, {
        enabled: true,
        endpoint: 'https://example.com/hook',
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('密钥') });
  });

  test('validates chat ids, label and secret length', () => {
    expect(applyEscalationInput(null, { chatIds: ['ou_x'] }).ok).toBe(false);
    expect(
      applyEscalationInput(null, { chatIds: ['oc_ok', 'bad id'] }).ok,
    ).toBe(false);
    expect(
      applyEscalationInput(null, {
        chatIds: Array.from({ length: 501 }, (_, i) => `oc_${i}`),
      }).ok,
    ).toBe(false);
    expect(applyEscalationInput(null, { buttonLabel: 'x'.repeat(21) }).ok).toBe(
      false,
    );
    expect(applyEscalationInput(null, { secret: 'short' }).ok).toBe(false);
    expect(applyEscalationInput(null, { secret: 'x'.repeat(257) }).ok).toBe(
      false,
    );
  });

  test('clears the label and the endpoint with null', () => {
    const result = applyEscalationInput(complete({ buttonLabel: '升级' }), {
      enabled: false,
      buttonLabel: null,
      endpoint: null,
    });
    expect(result).toMatchObject({
      ok: true,
      settings: { endpoint: '' },
    });
    if (result.ok) expect(result.settings.buttonLabel).toBeUndefined();
  });

  test('refuses an invalid endpoint without touching the stored one', () => {
    const result = applyEscalationInput(complete(), {
      endpoint: 'http://example.com/hook',
    });
    expect(result.ok).toBe(false);
  });
});

describe('stored form and public view', () => {
  test('round-trips through the stored string', () => {
    const settings = complete({ buttonLabel: '升级' });
    expect(parseStoredEscalation(serializeEscalation(settings))).toEqual(
      settings,
    );
  });

  test('malformed stored values count as not configured', () => {
    expect(parseStoredEscalation(undefined)).toBeNull();
    expect(parseStoredEscalation('{')).toBeNull();
    expect(parseStoredEscalation('[]')).toBeNull();
    const broken = parseStoredEscalation(
      JSON.stringify({ enabled: true, chatIds: ['bad'], endpoint: 'http://x' }),
    );
    expect(broken).toMatchObject({ chatIds: [], endpoint: '', secret: '' });
    expect(escalationAppliesToChat(broken, 'oc_abc')).toBe(false);
  });

  test('never exposes the secret', () => {
    const view = publicEscalation(complete());
    expect(view).toEqual({
      enabled: true,
      chatIds: ['oc_abc'],
      endpoint: 'https://example.com/hook',
      secretConfigured: true,
    });
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(publicEscalation(null)).toMatchObject({
      enabled: false,
      secretConfigured: false,
    });
  });
});

describe('where the button applies', () => {
  test('needs enabled, endpoint, secret and a whitelisted chat', () => {
    expect(escalationAppliesToChat(complete(), 'oc_abc')).toBe(true);
    expect(escalationAppliesToChat(complete(), 'oc_other')).toBe(false);
    expect(
      escalationAppliesToChat(complete({ enabled: false }), 'oc_abc'),
    ).toBe(false);
    expect(escalationAppliesToChat(complete({ endpoint: '' }), 'oc_abc')).toBe(
      false,
    );
    expect(escalationAppliesToChat(complete({ secret: '' }), 'oc_abc')).toBe(
      false,
    );
    expect(escalationAppliesToChat(null, 'oc_abc')).toBe(false);
  });

  test('label falls back to the default', () => {
    expect(escalationButtonLabel(complete())).toBe(DEFAULT_ESCALATION_LABEL);
    expect(escalationButtonLabel(complete({ buttonLabel: '找人' }))).toBe(
      '找人',
    );
  });
});
