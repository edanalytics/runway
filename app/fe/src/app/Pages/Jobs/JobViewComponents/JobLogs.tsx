import {
  Box,
  Button,
  Divider,
  Grid,
  HStack,
  Highlight,
  Spacer,
  Spinner,
  Switch,
  VStack,
} from '@chakra-ui/react';
import { getResourceErrors, getResourceSummaries, GetJobDto, GetRunDto } from '@edanalytics/models';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { getRunLogs } from '../../../api/queries/job.queries';
import { RunwaySearchInput } from '../../../components/RunwaySearchInput';
import { reportedSummaries } from './ResourceSummary';

const switchSx = {
  '.chakra-switch__track': {
    bg: 'blue.800',
    _checked: { bg: 'green.300' },
  },
  '.chakra-switch__thumb': { bg: 'blue.50' },
};

const linkProps = { variant: 'link', textStyle: 'button', textColor: 'green.100' } as const;

const LogLines = ({
  jobId,
  run,
  focusToggle,
}: {
  jobId: number;
  run: GetRunDto;
  focusToggle: () => void;
}) => {
  const logsQuery = getRunLogs(jobId.toString(), run.id);
  const isComplete = run.isComplete;
  const queryClient = useQueryClient();
  const {
    data,
    dataUpdatedAt,
    error,
    isPending,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    refetch,
    isRefetching,
  } = useInfiniteQuery(logsQuery);
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  const [wrapLines, setWrapLines] = useState(true);
  const [newestFirst, setNewestFirst] = useState(false);
  const [search, setSearch] = useState<string | undefined>();

  // Keyed by position in the stream, which stays put when filtering or sorting.
  // Timestamps are formatted once here rather than on every render of every line.
  const events = useMemo(
    () =>
      (data?.pages ?? [])
        .flatMap((page) => page.events)
        .map((e, key) => ({
          key,
          message: e.message,
          time: e.timestamp !== null ? new Date(e.timestamp).toLocaleString() : null,
        })),
    [data]
  );
  const query = search?.trim() ?? '';
  const shown = useMemo(() => {
    const term = query.toLowerCase();
    const matching = term ? events.filter((e) => e.message.toLowerCase().includes(term)) : events;
    return newestFirst ? [...matching].reverse() : matching;
  }, [events, query, newestFirst]);

  // A new search or order starts from its first line
  const logBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    logBox.current?.scrollTo({ top: 0 });
  }, [query, newestFirst]);

  if (isPending) {
    return <Spinner size="md" color="blue.50" speed="0.75s" />;
  }

  if (!data) {
    // The API answers 404 when the stream doesn't exist: the container hasn't written to it
    // yet, or it never did, or retention has expired it
    const notFound = statusCode === 404;
    return (
      <HStack gap="300" textStyle="body">
        {notFound ? (
          <Box role="status" opacity="0.6">
            {isComplete
              ? 'no executor logs were found for this run'
              : "no logs yet: the executor hasn't started writing them"}
          </Box>
        ) : (
          <Box role="status" textColor="pink.100">
            error loading logs
          </Box>
        )}
        {/* aria-disabled rather than isLoading, so the pressed button keeps focus. A retry that
            loads the lines unmounts it, so focus moves to the run's toggle. */}
        <Button
          {...linkProps}
          aria-disabled={isRefetching || undefined}
          rightIcon={isRefetching ? <Spinner size="xs" /> : undefined}
          onClick={async () => {
            if (isRefetching) {
              return;
            }
            const result = await refetch();
            if (result.data) {
              focusToggle();
            }
          }}
        >
          {notFound ? 'check again' : 'try again'}
        </Button>
      </HStack>
    );
  }

  // The API answers 400 when it rejects the cursor (for example, an expired one), and
  // retrying it would fail the same way. The loaded lines stay; reloading is the reader's call.
  const cursorRejected = isFetchNextPageError && statusCode === 400;
  const checkedAt = new Date(dataUpdatedAt).toLocaleTimeString();

  return (
    <VStack width="100%" alignItems="stretch" gap="300">
      {events.length > 0 && (
        <HStack gap="400" flexWrap="wrap">
          <RunwaySearchInput
            flex="1"
            minW="15em"
            placeholder="Search logs"
            value={search}
            onChange={setSearch}
          />
          <Spacer />
          <Switch
            textStyle="body"
            sx={switchSx}
            isChecked={newestFirst}
            onChange={(e) => setNewestFirst(e.target.checked)}
          >
            newest first
          </Switch>
          <Switch
            textStyle="body"
            sx={switchSx}
            isChecked={wrapLines}
            onChange={(e) => setWrapLines(e.target.checked)}
          >
            wrap lines
          </Switch>
        </HStack>
      )}
      <HStack gap="300" textStyle="body">
        <Box role="status" opacity="0.6">
          {!events.length
            ? 'no log events'
            : query
            ? `${shown.length.toLocaleString()} of ${events.length.toLocaleString()} lines match`
            : `${events.length.toLocaleString()} lines`}
        </Box>
        <Spacer />
        {/* A failed load or check keeps the lines already loaded; the link below retries it */}
        {error ? (
          <Box role="status" textColor="pink.100">
            {"couldn't check for more lines"}
          </Box>
        ) : (
          <Box role="status" opacity="0.6">
            {`checked at ${checkedAt}`}
          </Box>
        )}
        {cursorRejected && (
          <Button
            {...linkProps}
            onClick={() => {
              // Resetting unmounts this button, so move focus off it first
              focusToggle();
              queryClient.resetQueries({ queryKey: logsQuery.queryKey });
            }}
          >
            reload from start
          </Button>
        )}
        {/* Offered for finished runs too: background matching keeps logging after the run is done */}
        {hasNextPage && !cursorRejected && (
          <Button
            {...linkProps}
            aria-disabled={isFetchingNextPage || undefined}
            rightIcon={isFetchingNextPage ? <Spinner size="xs" /> : undefined}
            onClick={() => {
              if (!isFetchingNextPage) {
                fetchNextPage();
              }
            }}
          >
            check for more lines
          </Button>
        )}
      </HStack>
      {events.length > 0 && (
        <Box
          ref={logBox}
          as="pre"
          tabIndex={0}
          role="region"
          aria-label={`log lines, ${run.kind} run started ${run.createdOn.toLocaleString()}`}
          maxHeight="40rem"
          overflow="auto"
          padding="300"
          bg="blue.800"
          borderRadius="8px"
          fontFamily="mono"
          fontSize="sm"
          whiteSpace={wrapLines ? 'pre-wrap' : 'pre'}
          wordBreak={wrapLines ? 'break-word' : 'normal'}
          // Plain elements per line: a styled component for each of tens of thousands of lines is slow
          sx={{ '.log-time': { opacity: 0.6 } }}
        >
          {shown.length
            ? shown.map((event) => (
                <div key={event.key}>
                  {event.time !== null && <span className="log-time">{event.time} </span>}
                  {query ? (
                    <Highlight query={query} styles={{ bg: 'green.100', color: 'green.600' }}>
                      {event.message}
                    </Highlight>
                  ) : (
                    event.message
                  )}
                </div>
              ))
            : `no lines match "${query}"`}
        </Box>
      )}
    </VStack>
  );
};

// The students a run left unmatched. A fuzzy full run reports them through match results (the
// students its search left for review), other runs through the Executor's unmatched IDs.
const unmatchedStudents = (run: GetRunDto, job: GetJobDto) =>
  job.idMatchingMode === 'fuzzy' && run.kind === 'full' && run.status === 'success'
    ? job.studentMatchCounts.total
    : run.unmatchedStudentsInfo?.count ?? 0;

// The run's own outcome, not the job's: the records it failed and the students it left unmatched.
// Later send runs don't change it.
const runStatus = (run: GetRunDto, job: GetJobDto) => {
  if (run.status === 'new') return { label: 'queued', glyph: null, color: 'blue.50' };
  if (run.status === 'running') return { label: 'running', glyph: null, color: 'blue.50' };
  if (run.status === 'error') return { label: 'error', glyph: '✕', color: 'pink.100' };
  return getResourceErrors(run.summary, job.template.reportResources).length ||
    unmatchedStudents(run, job) > 0
    ? { label: 'complete with errors', glyph: '⚠', color: 'pink.100' }
    : { label: 'complete', glyph: '✓', color: 'green.100' };
};

const runSummary = (run: GetRunDto, job: GetJobDto) => {
  const parts = run.summary
    ? reportedSummaries(getResourceSummaries(run.summary), job.template.reportResources).map(
        ([resource, { success, failed }]) =>
          `${success.toLocaleString()} ${resource}` +
          (failed > 0 ? `, ${failed.toLocaleString()} failed` : '')
      )
    : [];
  const unmatched = unmatchedStudents(run, job);
  if (unmatched > 0) {
    parts.push(`${unmatched.toLocaleString()} unmatched students`);
  }
  return parts.join(' · ');
};

// On wide screens JobLogs lays every run out in one grid with these columns, and each run's group
// and header are subgrids of it, so the columns size to their content and line up from run to run:
// status | kind | started | summary | logs toggle
// Below `xl` the cells stack in one column instead, so nothing runs off a narrow screen.
const runColumns = 'max-content max-content max-content minmax(16rem, 1fr) fit-content(14rem)';

const RunLogs = ({ job, run }: { job: GetJobDto; run: GetRunDto }) => {
  // Logs come from CloudWatch, so only fetch them when someone asks
  const [isOpen, setIsOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const kindId = useId();
  const startedId = useId();
  const logsId = useId();
  const status = runStatus(run, job);
  const summary = runSummary(run, job);
  const statusId = useId();

  return (
    <Grid
      gridColumn="1 / -1"
      templateColumns="subgrid"
      role="group"
      aria-labelledby={`${kindId} ${startedId} ${statusId}`}
    >
      <Grid
        gridColumn="1 / -1"
        templateColumns="subgrid"
        alignItems="center"
        textStyle="body"
        whiteSpace={{ base: 'normal', xl: 'nowrap' }}
      >
        <HStack gap="200" color={status.color}>
          <Box aria-hidden width="1rem" textAlign="center" fontWeight="700">
            {status.glyph ?? <Spinner size="xs" label="" />}
          </Box>
          <Box id={statusId}>{status.label}</Box>
        </HStack>
        <Box id={kindId} textStyle="bodyBold">
          {run.kind} run
        </Box>
        <Box id={startedId}>started {run.createdOn.toLocaleString()}</Box>
        <Box whiteSpace="normal">{summary}</Box>
        {/* A run records its ECS task when it launches (see GetRunDto.hasEcsTask). A page that
            loaded the job in the moment before then can need a reload to show the toggle. */}
        <Box
          justifySelf={{ base: 'start', xl: 'end' }}
          textAlign={{ base: 'left', xl: 'right' }}
          whiteSpace="normal"
        >
          {run.hasEcsTask ? (
            <Button
              {...linkProps}
              ref={toggle}
              aria-expanded={isOpen}
              aria-controls={logsId}
              onClick={() => setIsOpen((open) => !open)}
            >
              {isOpen ? 'hide logs' : 'show logs'}
            </Button>
          ) : (
            <Box opacity="0.6">
              {run.isComplete
                ? "logs aren't available for this run"
                : 'no logs yet: the run is starting'}
            </Box>
          )}
        </Box>
      </Grid>
      <Box id={logsId} gridColumn="1 / -1" mt={isOpen ? '300' : undefined}>
        {isOpen && (
          <LogLines jobId={job.id} run={run} focusToggle={() => toggle.current?.focus()} />
        )}
      </Box>
    </Grid>
  );
};

export const JobLogs = ({ job }: { job: GetJobDto }) => {
  const runs = [...(job.runs ?? [])].sort((a, b) => b.id - a.id);

  if (!runs.length) {
    return (
      <Box textStyle="body" opacity="0.6">
        logs aren't available: this job hasn't run
      </Box>
    );
  }

  return (
    <Grid
      width="100%"
      templateColumns={{ base: 'minmax(0, 1fr)', xl: runColumns }}
      columnGap="300"
      rowGap="300"
    >
      {runs.map((run, i) => (
        <Fragment key={run.id}>
          {i > 0 && <Divider gridColumn="1 / -1" borderColor="blue.50-40" />}
          <RunLogs job={job} run={run} />
        </Fragment>
      ))}
    </Grid>
  );
};
