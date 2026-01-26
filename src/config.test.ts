import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { matchesTrigger, expandEnvVars } from './config.js';

describe('matchesTrigger', () => {
  describe('exact match', () => {
    it('matches when query equals trigger exactly', () => {
      expect(matchesTrigger('snowflake', ['snowflake'])).toBe(true);
    });

    it('does not match when query differs from trigger', () => {
      expect(matchesTrigger('postgres', ['snowflake'])).toBe(false);
    });
  });

  describe('substring match', () => {
    it('matches when trigger is substring of query', () => {
      expect(matchesTrigger('query snowflake database', ['snowflake'])).toBe(true);
    });

    it('matches when trigger appears at start of query', () => {
      expect(matchesTrigger('snowflake query', ['snowflake'])).toBe(true);
    });

    it('matches when trigger appears at end of query', () => {
      expect(matchesTrigger('query snowflake', ['snowflake'])).toBe(true);
    });

    it('does not match partial words', () => {
      // 'snow' is a substring of 'snowflake' query, so it matches
      expect(matchesTrigger('snowflake', ['snow'])).toBe(true);
      // But 'snowflake' is not a substring of 'snow'
      expect(matchesTrigger('snow', ['snowflake'])).toBe(false);
    });
  });

  describe('glob pattern', () => {
    it('matches glob pattern with .* wildcard', () => {
      expect(matchesTrigger('query database table', ['query.*table'])).toBe(true);
    });

    it('matches glob at start of pattern', () => {
      expect(matchesTrigger('find all users', ['.*users'])).toBe(true);
    });

    it('matches glob at end of pattern', () => {
      expect(matchesTrigger('select from users', ['select.*'])).toBe(true);
    });

    it('matches multiple wildcards in pattern', () => {
      expect(matchesTrigger('create new user account', ['create.*user.*account'])).toBe(true);
    });

    it('does not match when glob pattern parts are out of order', () => {
      expect(matchesTrigger('table query database', ['query.*table'])).toBe(false);
    });
  });

  describe('case insensitivity', () => {
    it('matches regardless of query case', () => {
      expect(matchesTrigger('SNOWFLAKE', ['snowflake'])).toBe(true);
      expect(matchesTrigger('Snowflake', ['snowflake'])).toBe(true);
    });

    it('matches regardless of trigger case', () => {
      expect(matchesTrigger('snowflake', ['SNOWFLAKE'])).toBe(true);
      expect(matchesTrigger('snowflake', ['Snowflake'])).toBe(true);
    });

    it('matches mixed case in both query and trigger', () => {
      expect(matchesTrigger('SnOwFlAkE', ['sNoWfLaKe'])).toBe(true);
    });

    it('applies case insensitivity to glob patterns', () => {
      expect(matchesTrigger('QUERY DATABASE TABLE', ['query.*table'])).toBe(true);
    });
  });

  describe('multiple triggers', () => {
    it('matches if any trigger matches', () => {
      expect(matchesTrigger('postgres', ['snowflake', 'postgres', 'mysql'])).toBe(true);
    });

    it('returns false only if no triggers match', () => {
      expect(matchesTrigger('mongodb', ['snowflake', 'postgres', 'mysql'])).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('returns false for empty triggers array', () => {
      expect(matchesTrigger('anything', [])).toBe(false);
    });

    it('handles empty query string', () => {
      expect(matchesTrigger('', ['trigger'])).toBe(false);
    });

    it('handles empty trigger string', () => {
      // Empty string is substring of any string
      expect(matchesTrigger('query', [''])).toBe(true);
    });
  });
});

describe('expandEnvVars', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Create a fresh copy of process.env for each test
    process.env = { ...originalEnv };
    // Mock console.error
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it('returns undefined for undefined input', () => {
    expect(expandEnvVars(undefined)).toBe(undefined);
  });

  it('expands ${VAR} when env var is set', () => {
    process.env.MY_API_KEY = 'secret123';
    const result = expandEnvVars({ key: '${MY_API_KEY}' });
    expect(result).toEqual({ key: 'secret123' });
  });

  it('skips entries where env var is not set (does not include partial expansion)', () => {
    // Unset var should cause the entry to be skipped entirely
    delete process.env.MISSING_VAR;
    const result = expandEnvVars({ key: '${MISSING_VAR}' });
    // Entry is skipped, so result should be undefined (empty object returns undefined)
    expect(result).toBe(undefined);
  });

  it('handles multiple vars in one value', () => {
    process.env.HOST = 'localhost';
    process.env.PORT = '5432';
    const result = expandEnvVars({ connection: '${HOST}:${PORT}' });
    expect(result).toEqual({ connection: 'localhost:5432' });
  });

  it('redacts var names in warning (check console.error was called)', () => {
    delete process.env.MY_SECRET_TOKEN;
    expandEnvVars({ key: '${MY_SECRET_TOKEN}' });

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('MY...EN') // Redacted form of MY_SECRET_TOKEN
    );
  });

  it('redacts short var names fully', () => {
    delete process.env.KEY;
    expandEnvVars({ key: '${KEY}' });

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('****') // Short names are fully redacted
    );
  });

  it('handles values with no vars (passthrough)', () => {
    const result = expandEnvVars({
      plain: 'no-variables-here',
      number: '12345'
    });
    expect(result).toEqual({
      plain: 'no-variables-here',
      number: '12345'
    });
  });

  it('mixes expanded and passthrough values', () => {
    process.env.DB_USER = 'admin';
    const result = expandEnvVars({
      user: '${DB_USER}',
      host: 'localhost'
    });
    expect(result).toEqual({
      user: 'admin',
      host: 'localhost'
    });
  });

  it('skips entry with partial expansion (one var set, one missing)', () => {
    process.env.GOOD_VAR = 'value';
    delete process.env.BAD_VAR;
    const result = expandEnvVars({
      mixed: '${GOOD_VAR}:${BAD_VAR}',
      good: '${GOOD_VAR}'
    });
    // The 'mixed' entry should be skipped because BAD_VAR is not set
    // (it will still have ${BAD_VAR} in it after partial expansion)
    expect(result).toEqual({ good: 'value' });
  });

  it('returns undefined for empty result object', () => {
    delete process.env.MISSING;
    const result = expandEnvVars({ only: '${MISSING}' });
    expect(result).toBe(undefined);
  });
});
