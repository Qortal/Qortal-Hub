import { describe, expect, it } from 'vitest';
import goldenAnswers from '../goldenAnswers.json';
import { lookupGoldenAnswer } from '../goldenMatch';

const REMOVAL = /will be removed|being removed|setting warns/i;

// The Threads setting in Q-Chat settings shows no removal notice any more
// and Threads are staying, so Qortino's answers must not say otherwise.
describe('Qortino answer about the Hub Threads setting', () => {
  for (const question of [
    "What is the Threads setting in Hub's Q-Chat?",
    'legacy threads hub',
    'threads removed hub',
  ]) {
    it(`describes the setting without a removal notice: ${question}`, () => {
      const entry = lookupGoldenAnswer(question).instant?.entry;
      expect(entry?.id).toBe('hub-083');
      expect(entry!.a).toMatch(/Legacy/);
      expect(entry!.a).toMatch(/Threads/);
      expect(entry!.a).not.toMatch(REMOVAL);
    });
  }

  it('answers "What are threads?" without saying Threads will be removed', () => {
    const entry = lookupGoldenAnswer('What are threads?').instant?.entry;
    expect(entry?.a).toMatch(/Threads/);
    expect(entry!.a).not.toMatch(REMOVAL);
  });

  it('has no curated answer that says Threads will be removed', () => {
    const saying = goldenAnswers.entries
      .filter((e) => /thread/i.test(e.a) && REMOVAL.test(e.a))
      .map((e) => e.id);
    expect(saying).toEqual([]);
  });
});
