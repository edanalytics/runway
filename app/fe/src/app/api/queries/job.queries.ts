import {
  GetJobDto,
  PostJobDto,
  PostJobResponseDto,
  PutJobParamsDto,
  GetFileDto,
  GetRunUpdateDto,
  JobErrorWrapperDto,
  PutJobResolveDto,
  GetOutputFileDto,
  GetStudentMatchResultsDto,
  GetIdrsStudentDto,
  PostStudentMatchDecisionDto,
  PostStudentMatchDecisionResponseDto,
  PostStudentMatchSubmitDto,
  PostStudentMatchSubmitResponseDto,
  StudentSearchDetailsDto,
  GetRunLogsDto,
} from '@edanalytics/models';
import { EntityQueryBuilder } from './builder';
import { apiClient, methods } from '../methods';
import { infiniteQueryOptions, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

export const jobQueries = new EntityQueryBuilder({ classNamePlural: 'Jobs' })
  .getAll({ ResDto: GetJobDto })
  .getOne({ ResDto: GetJobDto })
  .post({ ReqDto: PostJobDto, ResDto: PostJobResponseDto })
  .put(
    {
      key: 'start',
      ReqDto: PutJobParamsDto,
      ResDto: GetJobDto,
      keysToInvalidate: () => [['jobs', 'list']],
    },
    ({ id }) => `/jobs/${id}/start`
  )
  .build();

export const putJobResolve = (
  job: GetJobDto,
  invalidateJobSummary = useInvalidateJobSummary(job.id)
) => ({
  mutationFn: (putResolveDto: PutJobResolveDto) =>
    methods.put(`/jobs/${job.id}/resolve`, PutJobResolveDto, GetJobDto, putResolveDto),
  onSuccess: invalidateJobSummary,
});

export const getJobStatusUpdates = (jobId: string) => ({
  queryKey: ['jobs', jobId, 'status-updates'],
  queryFn: () => methods.getMany(`/jobs/${jobId}/status-updates`, GetRunUpdateDto),
});

export const getJobErrors = (jobId: string) => ({
  queryKey: ['jobs', jobId, 'errors'],
  queryFn: () => methods.getMany(`/jobs/${jobId}/errors`, JobErrorWrapperDto),
});

export const getInputFileDownloadUrl = async ({
  jobId,
  templateKey,
}: Pick<GetFileDto, 'jobId' | 'templateKey'>) => {
  const url = await apiClient.get<string, string>(`/jobs/${jobId}/files/${templateKey}`);
  if (typeof url !== 'string') {
    throw new Error('Invalid download url');
  }
  return url;
};

export const getOutputFileDownloadUrl = async ({
  jobId,
  fileName,
}: {
  jobId: GetJobDto['id'];
  fileName: string;
}) => {
  const url = await apiClient.get<string, string>(
    `/jobs/${jobId}/output-files/${encodeURIComponent(fileName)}`
  );
  if (typeof url !== 'string') {
    throw new Error('Invalid download url');
  }
  return url;
};

export const getJobStudentMatchResults = (jobId: string) => ({
  queryKey: ['jobs', jobId, 'student-match-results'],
  queryFn: () => methods.getOne(`/jobs/${jobId}/student-match-results`, GetStudentMatchResultsDto),
});

/** The route for one of a job's students to match. Correlation ids are opaque, so encoded. */
const studentMatchUrl = (jobId: string, correlationId: string) =>
  `/jobs/${jobId}/student-match-results/${encodeURIComponent(correlationId)}`;

export const postStudentMatchDecision = (
  jobId: string,
  correlationId: string,
  dto: PostStudentMatchDecisionDto
) =>
  methods.post(
    `${studentMatchUrl(jobId, correlationId)}/decisions`,
    PostStudentMatchDecisionDto,
    PostStudentMatchDecisionResponseDto,
    dto
  );

export const postStudentMatchSearch = (
  jobId: string,
  correlationId: string,
  dto: StudentSearchDetailsDto
) =>
  methods.postMany(
    `${studentMatchUrl(jobId, correlationId)}/search`,
    StudentSearchDetailsDto,
    GetIdrsStudentDto,
    dto
  );

export const postStudentMatchSubmit = (jobId: string, dto: PostStudentMatchSubmitDto) =>
  methods.post(
    `/jobs/${jobId}/student-match-results/submit`,
    PostStudentMatchSubmitDto,
    PostStudentMatchSubmitResponseDto,
    dto
  );

export const getJobOutputFiles = (jobId: string) => ({
  queryKey: ['jobs', jobId, 'output-files'],
  queryFn: () => methods.getMany(`/jobs/${jobId}/output-files`, GetOutputFileDto),
});

export const useInvalidateJobQueries = (jobId: string | number) => {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ['jobs', jobId.toString()] });
    queryClient.invalidateQueries({ queryKey: ['jobs', `detail-${jobId}`] });
  };
};

// A cursor belongs to one run's log stream. Keyed outside ['jobs', jobId] so a stage
// change doesn't refetch every loaded page of every open run, and never stale on its
// own: it fetches when opened, on "check for more lines", or on retry.
export const getRunLogs = (jobId: string, runId: number) =>
  infiniteQueryOptions({
    queryKey: ['run-logs', jobId, runId],
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ pageParam }) =>
      methods.getOne(`/jobs/${jobId}/runs/${runId}/logs`, GetRunLogsDto, {
        params: pageParam ? { cursor: pageParam } : undefined,
      }),
    initialPageParam: null as string | null,
    // Set except when CloudWatch gave no token, so a check at the end of the logs fetches lines
    // written since
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
/**
 * Refreshes where a job's status, counts and combined summary show: its page
 * and the jobs table. Unlike `useInvalidateJobQueries`, not the job's other
 * reads, such as its match results, which a caller may be refreshing itself.
 */
export const useInvalidateJobSummary = (jobId: string | number) => {
  const queryClient = useQueryClient();
  return useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['jobs', 'list'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs', `detail-${jobId}`] }),
      ]),
    [jobId, queryClient]
  );
};
