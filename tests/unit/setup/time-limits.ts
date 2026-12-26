/** WRECK-T13 keeps these two files at Vitest's own limit of 5 s, so that a slow city simulation shows up as a failure. */
const CITY_TESTS = /\/tests\/unit\/city-(?:combat|compiler)\.test\.ts$/;

/**
 * How long one test may run, or nothing for Vitest's own limit. The fleet runs these tests on a shared, busy machine,
 * where a healthy test that takes 1.4 s alone needed more than 5 s.
 */
export function testTimeLimit(path: string): number | undefined {
  return CITY_TESTS.test(path) ? undefined : 30_000;
}

/**
 * How long a `findBy` or `waitFor` waits for the screen. Testing Library's own limit of 1 s fails a healthy test on
 * that same busy machine. It stays under a test's limit, so a screen that never comes is named in the failure.
 */
export const SCREEN_WAIT_MS = 10_000;
