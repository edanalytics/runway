import { Injectable, Logger } from '@nestjs/common';
import type { Run } from '@prisma/client';
import {
  CloudWatchLogsClient,
  GetLogEventsCommand,
  GetLogEventsCommandOutput,
  InvalidParameterException,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { AppConfigService } from '../../config/app-config.service';
import {
  executorLogGroupName,
  executorLogStreamName,
  isExecutorTaskSize,
} from './executor-task-names';
import { MockExecutorLogsClient } from './executor-logs.mock-client';

const PAGE_SIZE = 10000;
// GetLogEvents can return short or empty pages before the end of a stream, so
// keep requesting until the page is full or CloudWatch reports the end, which
// costs one extra request at the end. Cap the requests rather than following
// short pages indefinitely.
const MAX_REQUESTS_PER_PAGE = 5;
// Bounds the whole page, SDK retries included, so a slow CloudWatch fails the
// request rather than hanging it. Up to five requests, each capped at
// CloudWatch's 1 MB, filling a page of at most 10,000 events at a few
// seconds each, and well under the load balancer's 60s idle timeout. The SDK's
// retry backoff doesn't observe the signal, so a page can outlast the bound by
// the backoff delay.
const PAGE_DEADLINE_MS = 15000;

export type ExecutorLogPage = {
  events: { timestamp: number | null; message: string }[];
  nextCursor: string | null;
  atEnd: boolean;
};

export type GetExecutorLogsResult =
  | { status: 'SUCCESS'; data: ExecutorLogPage }
  | { status: 'ERROR'; code: 'NO_TASK' | 'STREAM_NOT_FOUND' | 'INVALID_CURSOR' };

@Injectable()
export class ExecutorLogsService {
  private readonly logger = new Logger(ExecutorLogsService.name);
  private readonly logsClient: {
    send(
      command: GetLogEventsCommand,
      options?: { abortSignal?: AbortSignal }
    ): Promise<GetLogEventsCommandOutput>;
  };

  constructor(private readonly appConfig: AppConfigService) {
    const localLogs = this.appConfig.get('LOCAL_EXECUTOR_LOGS');
    if (localLogs && !this.appConfig.isDevEnvironment()) {
      this.logger.warn(`LOCAL_EXECUTOR_LOGS=${localLogs} is set but NODE_ENV is not "development"`);
    }
    this.logsClient =
      localLogs === 'mock' && this.appConfig.isDevEnvironment()
        ? new MockExecutorLogsClient()
        : new CloudWatchLogsClient({ region: this.appConfig.get('AWS_REGION') });
  }

  // Executor logs for a run's task, oldest first. The caller must already have
  // checked that the run belongs to a job the user may read. Pass the returned
  // cursor back to get the next page. atEnd marks the current end of the
  // stream; while the executor is still writing, the cursor picks up lines
  // written since.
  async getLogs(
    run: Pick<Run, 'ecsTaskArn' | 'taskSize'>,
    cursor?: string
  ): Promise<GetExecutorLogsResult> {
    if (!run.ecsTaskArn || !isExecutorTaskSize(run.taskSize)) {
      return { status: 'ERROR', code: 'NO_TASK' };
    }

    const envLabel = this.appConfig.get('ENVLABEL');
    if (!envLabel) {
      throw new Error('ENVLABEL must be set in order to locate executor logs');
    }

    const logGroupName = executorLogGroupName(envLabel, run.taskSize);
    const logStreamName = executorLogStreamName(envLabel, run.taskSize, run.ecsTaskArn);

    const events: ExecutorLogPage['events'] = [];
    let token = cursor;
    const abortSignal = AbortSignal.timeout(PAGE_DEADLINE_MS);
    for (let i = 0; i < MAX_REQUESTS_PER_PAGE && events.length < PAGE_SIZE; i++) {
      let response;
      try {
        response = await this.logsClient.send(
          new GetLogEventsCommand({
            logGroupName,
            logStreamName,
            startFromHead: true,
            limit: PAGE_SIZE - events.length,
            nextToken: token,
          }),
          { abortSignal }
        );
      } catch (e) {
        // The stream doesn't exist until the container writes to it, and
        // disappears when the log group's retention expires it. A missing log
        // group lands here too, so name both in case the names have drifted
        // from the ECS task definitions.
        if (e instanceof ResourceNotFoundException) {
          this.logger.warn(`Executor log stream not found: ${logGroupName} ${logStreamName}`);
          return { status: 'ERROR', code: 'STREAM_NOT_FOUND' };
        }
        // A cursor CloudWatch won't accept, such as one from another run's
        // stream, is the caller's mistake rather than a failure. Only the
        // first request uses it; later ones use CloudWatch's own tokens.
        if (e instanceof InvalidParameterException && token === cursor && cursor !== undefined) {
          return { status: 'ERROR', code: 'INVALID_CURSOR' };
        }
        throw e;
      }

      events.push(
        ...(response.events ?? []).map((e) => ({
          timestamp: e.timestamp ?? null,
          message: e.message ?? '',
        }))
      );

      // At the end of a stream, CloudWatch returns the token it was given
      const nextToken = response.nextForwardToken;
      if (!nextToken || nextToken === token) {
        return { status: 'SUCCESS', data: { events, nextCursor: token ?? null, atEnd: true } };
      }
      token = nextToken;
    }

    return { status: 'SUCCESS', data: { events, nextCursor: token ?? null, atEnd: false } };
  }
}
