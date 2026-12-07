type LogPage = { events: unknown[]; nextCursor: string | null; atEnd: boolean };

// A check that found nothing new comes back as an empty page at the end, with the
// cursor it was given. Every later refetch would replay it, and the page before it
// already ends at the same position. An empty page whose cursor moved is not that:
// the API returns one when it gave up on a stretch of empty reads before the end,
// and the next fetch has to continue from its cursor.
export const isRedundantLastPage = (pages: LogPage[]) => {
  if (pages.length < 2) {
    return false;
  }
  const [previous, last] = pages.slice(-2);
  return last.events.length === 0 && last.atEnd && last.nextCursor === previous.nextCursor;
};
