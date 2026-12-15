import { describe, expect, it } from 'vitest';
import { loadConfig, PUBLIC_MIN_DELAY_MIN } from '../../src/config.js';

const base = { COINGECKO_API_KEY: 'test', LLM_API_KEY: 'test', LLM_BASE_URL: 'https://llm.test/v1' };

describe('public dashboard delay floor', () => {
  it('refuses a public dashboard delayed less than an hour', () => {
    expect(() => loadConfig({ ...base, DASHBOARD_PUBLIC: 'true', DASHBOARD_DELAY_MIN: '0' })).toThrow(/DASHBOARD_DELAY_MIN/);
    expect(() => loadConfig({ ...base, DASHBOARD_PUBLIC: 'true', DASHBOARD_DELAY_MIN: String(PUBLIC_MIN_DELAY_MIN - 1) })).toThrow();
  });

  it('accepts a public dashboard at or above the floor', () => {
    expect(loadConfig({ ...base, DASHBOARD_PUBLIC: 'true' }).DASHBOARD_DELAY_MIN).toBeGreaterThanOrEqual(PUBLIC_MIN_DELAY_MIN);
    expect(loadConfig({ ...base, DASHBOARD_PUBLIC: 'true', DASHBOARD_DELAY_MIN: '90' }).DASHBOARD_DELAY_MIN).toBe(90);
  });

  it('leaves the private dashboard free to use a shorter delay', () => {
    expect(loadConfig({ ...base, DASHBOARD_PUBLIC: 'false', DASHBOARD_DELAY_MIN: '5' }).DASHBOARD_DELAY_MIN).toBe(5);
  });
});
