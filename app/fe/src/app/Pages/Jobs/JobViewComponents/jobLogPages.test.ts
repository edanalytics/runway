import { describe, expect, it } from '@jest/globals';
import { isRedundantLastPage } from './jobLogPages';

const page = (nextCursor: string | null, atEnd: boolean, lines = 0) => ({
  events: Array.from({ length: lines }, () => ({ timestamp: 1, message: 'line' })),
  nextCursor,
  atEnd,
});

describe('isRedundantLastPage', () => {
  it('drops an empty page at the end that repeats the previous cursor', () => {
    expect(isRedundantLastPage([page('f/5', true, 5), page('f/5', true)])).toBe(true);
  });

  it('keeps an empty page whose cursor advanced, or the next fetch would repeat the old cursor', () => {
    expect(isRedundantLastPage([page('f/5', false, 5), page('f/9', false)])).toBe(false);
  });

  it('keeps an empty page that flips the end flag, or load more would repeat its cursor', () => {
    expect(isRedundantLastPage([page('f/5', false, 5), page('f/5', true)])).toBe(false);
  });

  it('keeps a page with lines', () => {
    expect(isRedundantLastPage([page('f/5', true, 5), page('f/6', true, 1)])).toBe(false);
  });

  it('keeps a lone page', () => {
    expect(isRedundantLastPage([page(null, true)])).toBe(false);
    expect(isRedundantLastPage([])).toBe(false);
  });
});
