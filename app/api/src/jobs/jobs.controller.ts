import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { PRISMA_APP_USER } from '../database';
import { Prisma, PrismaClient } from '@prisma/client';
import { JobsService } from './jobs.service';
import { ExecutorLogsService } from '../earthbeam/executor/executor-logs.service';
import { FileService } from '../files/file.service';
import { noStudentsToMatch, StudentMatchReviewService } from './student-match-review.service';
import { StudentMatchSubmitService } from './student-match-submit.service';
import { Tenant } from '../auth/helpers/tenant.decorator';
import { SkipTenantOwnership } from '../auth/authorization/skip-tenant-ownership.decorator';
import type { Tenant as TTenant, User } from '@prisma/client';
import {
  AUTO_MATCHES_FILE_NAME,
  UNMATCHED_STUDENTS_FILE_NAME,
  GetJobDto,
  GetSessionDataDto,
  IPassportSession,
  NOTE_CHAR_LIMIT,
  PostJobDto,
  PostJobResponseDto,
  toGetRunLogsDto,
  PostStudentMatchDecisionDto,
  PostStudentMatchSubmitDto,
  PutJobResolveDto,
  StudentCorrelationIdDto,
  StudentSearchDetailsDto,
  toGetJobDto,
  toGetOutputFileDto,
  toGetRunUpdateDto,
  toGetStudentMatchResultsDto,
  toGetIdrsStudentDto,
  toJobErrorWrapperDto,
  toPostStudentMatchDecisionResponseDto,
  toPostStudentMatchSubmitResponseDto,
} from '@edanalytics/models';
import { plainToInstance } from 'class-transformer';
import { TenantOwnershipGuard } from '../auth/authorization/tenant-ownership.guard';
import { TenantResourceKey } from '../auth/authorization/tenant-resource-key.decorator';
import { PostJobNoteDto, PutJobNoteDto, toGetJobNoteDto } from 'models/src/dtos/job-note.dto';
import { AllowMetatenant } from '../auth/authorization/allow-metatenant.decorator';
import { Authorize } from '../auth/helpers/authorize.decorator';
import { ReqSession } from '../auth/helpers/session.decorator';

/**
 * An unexpected failure's error name, and its SQLSTATE when Prisma reports
 * one, for a log line. Never the message, which for a database error can
 * quote row values.
 */
const failureCause = (err: unknown) => {
  const sqlstate =
    err instanceof Prisma.PrismaClientKnownRequestError && typeof err.meta?.code === 'string'
      ? ` sqlstate=${err.meta.code}`
      : '';
  return `${err instanceof Error ? err.name : 'unknown'}${sqlstate}`;
};

/**
 * The request's job if it's in fuzzy mode, or a 403. Only a fuzzy job's
 * students are decided, searched for or submitted: in background mode the
 * ID-based run has already delivered, so there is nothing left to act on.
 */
const fuzzyJobOrThrow = (req: Request) => {
  if (!req.job) {
    // Set by the job middleware; fail closed if it ever isn't.
    throw new InternalServerErrorException('No job on the request');
  }
  if (req.job.idMatchingMode !== 'fuzzy') {
    throw new ForbiddenException('Forbidden');
  }
  return req.job;
};

/** A run's auto-matches output file, if it recorded one, for `GetJobDto.hasAutoMatches`. */
const autoMatchesFile = {
  where: { name: AUTO_MATCHES_FILE_NAME },
  select: { name: true },
} satisfies Prisma.Run$runOutputFileArgs;

@Controller()
@ApiTags('Job')
@TenantResourceKey('job')
@UseGuards(TenantOwnershipGuard)
export class JobsController {
  private logger = new Logger(JobsController.name);
  constructor(
    @Inject(PRISMA_APP_USER) private prisma: PrismaClient,
    private jobService: JobsService,
    private executorLogsService: ExecutorLogsService,
    private fileService: FileService,
    private studentMatchReview: StudentMatchReviewService,
    private studentMatchSubmit: StudentMatchSubmitService
  ) {}

  @Get()
  @SkipTenantOwnership()
  async findAll(@Tenant() tenant: TTenant) {
    const jobs = await this.prisma.job.findMany({
      where: { tenantCode: tenant.code, partnerId: tenant.partnerId, runs: { some: {} } },
      include: {
        schoolYear: true,
        runs: { include: { runOutputFile: autoMatchesFile } },
        files: true,
        createdBy: true,
      },
    });
    return toGetJobDto(await this.studentMatchReview.withStudentMatchCounts(jobs));
  }

  @Get(':jobId')
  @AllowMetatenant('job.metatenant.read')
  async findOne(
    @Param('jobId', new ParseIntPipe())
    jobId: number
  ) {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: {
        schoolYear: true,
        files: true,
        runs: {
          include: {
            runError: true,
            runUpdate: true,
            runOutputFile: autoMatchesFile,
          },
        },
      },
    });

    if (!job) {
      return new NotFoundException(`Job not found: ${jobId}`);
    }

    const [counted] = await this.studentMatchReview.withStudentMatchCounts([job]);
    return toGetJobDto(counted);
  }

  @Get(':jobId/files/:templateKey')
  @AllowMetatenant('job.metatenant.read')
  async downloadUrlForInputFile(
    @Param('jobId', new ParseIntPipe()) jobId: number,
    @Param('templateKey') templateKey: string
  ) {
    const url = await this.jobService.getDownloadUrlForInputFile(jobId, templateKey);
    if (!url) {
      return new NotFoundException(
        `File not found for job ${jobId} and template key ${templateKey}`
      );
    }
    return url;
  }
  @Get(':jobId/output-files')
  @AllowMetatenant('job.metatenant.output-files.read')
  @Authorize('job.output-files.read')
  async getOutputFiles(@Req() req: Request) {
    const fileBasePath = req.job?.fileBasePath;
    if (!fileBasePath) {
      // Set by the job middleware; fail closed if it ever isn't.
      throw new InternalServerErrorException('No job on the request');
    }
    return toGetOutputFileDto(await this.fileService.listFilesAtPath(`${fileBasePath}/output/`));
  }

  @Get(`:jobId/output-files/${UNMATCHED_STUDENTS_FILE_NAME}`)
  @AllowMetatenant('job.metatenant.read')
  async downloadUrlForUnmatchedStudentsOutputFile(
    @Param('jobId', new ParseIntPipe()) jobId: number,
    @Req() req: Request
  ) {
    return this.downloadUrlForNamedOutputFile(jobId, UNMATCHED_STUDENTS_FILE_NAME, req);
  }

  // Like the review read, this is under the match-results privileges
  // rather than job.output-files.read, since it holds students' details
  @Get(`:jobId/output-files/${AUTO_MATCHES_FILE_NAME}`)
  @AllowMetatenant('job.metatenant.match-results.read')
  @Authorize('job.match-results.read')
  async downloadUrlForAutoMatchesOutputFile(
    @Param('jobId', new ParseIntPipe()) jobId: number,
    @Req() req: Request
  ) {
    return this.downloadUrlForNamedOutputFile(jobId, AUTO_MATCHES_FILE_NAME, req);
  }

  // downloadUrlForNamedOutputFile mirrors these privileges: narrow one, narrow the other
  @Get(':jobId/output-files/:fileName')
  @AllowMetatenant('job.metatenant.output-files.read')
  @Authorize('job.output-files.read')
  async downloadUrlForOutputFile(
    @Param('jobId', new ParseIntPipe()) jobId: number,
    @Param('fileName') fileName: string,
    @Req() req: Request
  ) {
    const fileBasePath = req.job?.fileBasePath;
    if (!fileBasePath) {
      // Set by the job middleware; fail closed if it ever isn't.
      throw new InternalServerErrorException('No job on the request');
    }
    return this.presignListedOutputFile(jobId, decodeURIComponent(fileName), fileBasePath);
  }

  /**
   * Presigns a key only if the live listing of output/ returned it. The file name comes from the
   * URL, so checking a key built from it (doesFileExist) would need its own guard against `..`,
   * leading slashes and the like; the listing needs none, and serves exactly the files the list
   * shows. Lists S3 rather than reading run_output_file, which has rows only for the two files the
   * app reads by name.
   */
  private async presignListedOutputFile(jobId: number, fileName: string, fileBasePath: string) {
    const outputFiles = await this.fileService.listFilesAtPath(`${fileBasePath}/output/`);
    const outputFile = outputFiles.find((f) => f.name === fileName);
    if (!outputFile) {
      throw new NotFoundException(`File not found for job ${jobId} and file ${fileName}`);
    }
    return this.fileService.getPresignedDownloadUrl({
      fullPath: outputFile.key,
      nameForDownload: outputFile.name,
    });
  }

  /**
   * The download URL for one of the two output files the app reads by name.
   *
   * Normally completeRun recorded the file in run_output_file when the full run reported done,
   * and the route's own privileges decide who gets it.
   *
   * With no row, the file can still be in output/: the Executor may have written it after done,
   * as it always does a background job's auto_matches.csv. Then only a caller the generic
   * output-file route would serve gets it, from the live listing. Anyone else gets the 404 they
   * would get without this fallback.
   */
  private async downloadUrlForNamedOutputFile(jobId: number, fileName: string, req: Request) {
    // The recorded file. The route's decorators have already authorized the caller.
    const recordedFileUrl = await this.jobService.getDownloadUrlForOutputFile(jobId, fileName);
    if (recordedFileUrl) {
      return recordedFileUrl;
    }

    // No row, so fall back to the live listing, for callers who hold the generic route's
    // privileges (its @Authorize and @AllowMetatenant): narrow one, narrow the other.
    const job = req.job;
    if (!job?.fileBasePath) {
      // Set by the job middleware; fail closed if it ever isn't.
      throw new InternalServerErrorException('No job on the request');
    }
    const session = plainToInstance(GetSessionDataDto, req.user);

    // Every caller needs job.output-files.read.
    const mayReadOutputFiles = session.privileges.has('job.output-files.read');

    // A job in another tenant also needs job.metatenant.output-files.read. The tenant ownership
    // guard has already checked that tenant is the session's or a descendant of it.
    const isSessionTenantJob =
      job.tenantCode === session.tenant?.code && job.partnerId === session.tenant?.partnerId;
    const mayReadThisTenantsOutputFiles =
      isSessionTenantJob || session.privileges.has('job.metatenant.output-files.read');

    if (!mayReadOutputFiles || !mayReadThisTenantsOutputFiles) {
      throw new NotFoundException(`File not found for job ${jobId} and file ${fileName}`);
    }
    return this.presignListedOutputFile(jobId, fileName, job.fileBasePath);
  }

  @Get(':jobId/status-updates')
  @AllowMetatenant('job.metatenant.read')
  async getStatusUpdates(
    @Param('jobId', new ParseIntPipe())
    jobId: number
  ) {
    const updates = await this.jobService.getStatusUpdates(jobId);
    return updates ? toGetRunUpdateDto(updates) : null;
  }

  @Get(':jobId/errors')
  @AllowMetatenant('job.metatenant.read')
  async getErrors(
    @Param('jobId', new ParseIntPipe())
    jobId: number
  ) {
    const errors = await this.jobService.getErrors(jobId);
    return errors ? toJobErrorWrapperDto(errors) : null;
  }

  @Get(':jobId/runs/:runId/logs')
  @AllowMetatenant('job.metatenant.logs.read')
  @Authorize('job.logs.read')
  async getLogs(
    @Param('jobId', new ParseIntPipe()) jobId: number,
    @Param('runId', new ParseIntPipe()) runId: number,
    @Query('cursor') cursor?: unknown
  ) {
    // Express turns a repeated query param into an array
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '')) {
      throw new BadRequestException('cursor must be a single, non-empty string');
    }
    // The guards admitted the job, not the run, so scoping by job is the authorization check
    const run = await this.prisma.run.findFirst({
      where: { id: runId, jobId },
      select: { ecsTaskArn: true, taskSize: true },
    });
    if (!run) {
      throw new NotFoundException(`Run ${runId} not found for job ${jobId}`);
    }
    const result = await this.executorLogsService.getLogs(run, cursor);
    if (result.status === 'SUCCESS') {
      return toGetRunLogsDto(result.data);
    }
    switch (result.code) {
      case 'INVALID_CURSOR':
        throw new BadRequestException(`Invalid cursor for run ${runId} of job ${jobId}`);
      case 'NO_TASK':
        throw new NotFoundException(`No executor task recorded for run ${runId} of job ${jobId}`);
      case 'STREAM_NOT_FOUND':
        throw new NotFoundException(`Executor logs not found for run ${runId} of job ${jobId}`);
      default: {
        const unhandled: never = result.code;
        throw new InternalServerErrorException(`Unknown error reading logs: ${unhandled}`);
      }
    }
  }

  /**
   * To fully prepare a job, we need to:
   * 1. Gather user input to choose a type of job, input files, and some job params
   * 2. Save this to the DB and get a job ID
   * 3. Get presigned URLs where the client can save (path includes Job ID)
   * 4. Upload files in S3 (done by client, directly to S3)
   * 5. Send the job to ECS (:jobId/start handler)
   */
  @Post()
  @SkipTenantOwnership()
  async initialize(@Body() createJobDto: PostJobDto, @Tenant() tenant: TTenant) {
    // ─── Verify bundle is enabled for partner ───────────────────────────────
    await this.prisma.partnerEarthmoverBundle
      .findUniqueOrThrow({
        where: {
          partnerId_earthmoverBundleKey: {
            partnerId: tenant.partnerId,
            earthmoverBundleKey: createJobDto.template.path,
          },
        },
      })
      .catch(() => {
        throw new BadRequestException(
          `Bundle not found or not enabled for partner: ${createJobDto.template.path}`
        );
      });

    const destination = await this.jobService.resolveJobDestination({
      schoolYearId: createJobDto.schoolYearId,
      tenant,
    });
    if (destination.status === 'error') {
      const year = createJobDto.schoolYearId;
      const messages: Record<typeof destination.code, string> = {
        school_year_config_missing: `School year is not enabled: ${year}`,
        school_year_disabled: `School year is not enabled: ${year}`,
        ods_not_found: `No ODS found for school year: ${year}`,
        roster_unavailable: `No roster file found and cross-year matching not enabled for school year: ${year}`,
      };
      throw new BadRequestException(messages[destination.code]);
    }

    // Flatten params to Record<string, string>
    // Service will add fresh metadata from the bundle. We shouldn't trust the metadata coming in here anyway.
    const flatParams = Object.fromEntries(
      createJobDto.inputParams
        .map((p) => [p.templateKey, p.value])
        .filter((p): p is [string, string] => p[1] !== null && p[1] !== undefined) // filter out params user didn't give a value
    );

    // ─── Create job ───────────────────────────────────────────────────────────
    const result = await this.jobService.createJob(
      {
        bundlePath: createJobDto.template.path,
        odsId: destination.data.odsId,
        sendToOds: destination.data.sendToOds,
        schoolYearId: destination.data.schoolYearId,
        files: createJobDto.files,
        params: flatParams,
      },
      tenant,
      this.prisma
    );

    // ─── Handle result ────────────────────────────────────────────────────────
    if (result.status === 'error') {
      throw new BadRequestException(result.message);
    }

    const uploadUrls = await this.jobService.getUploadUrls(result.job.files);
    return plainToInstance(PostJobResponseDto, {
      id: result.job.id,
      uploadLocations: uploadUrls,
    });
  }

  @Put(':jobId/start')
  async start(@Param('jobId', ParseIntPipe) jobId: GetJobDto['id']) {
    // assumes route only called if file upload succeeded, could be made more robust
    const updatedJob = await this.jobService.updateFileStatusForJob(
      jobId,
      'upload_complete',
      this.prisma
    );

    const res = await this.jobService.startJob(updatedJob, this.prisma);
    if (res.status === 'SUCCESS') {
      // The frontend's put helpers require a response DTO, though nothing reads
      // this one, so the counts are placeholders. Returning nothing here, from
      // resolve and from note updates needs those helpers to allow empty
      // responses: a separate cleanup.
      return toGetJobDto({ ...updatedJob, studentMatchCounts: noStudentsToMatch });
    } else if (res.code === 'job_config_incomplete') {
      throw new BadRequestException(`Job config incomplete: ${jobId}`);
    } else if (res.code === 'job_already_started') {
      throw new BadRequestException(`Job already started: ${jobId}`);
    } else if (res.code === 'failed_to_start_executor') {
      throw new InternalServerErrorException(`Failed to start job ${jobId}`);
    } else {
      const unhandled: never = res.code;
      this.logger.error(`Unknown return value from starting job ${jobId}. 
        Result: ${unhandled}
        Job: ${JSON.stringify(updatedJob, null, 2)}`);
      throw new InternalServerErrorException(`Unknown error starting job ${jobId}`);
    }
  }

  @Put(':jobId/resolve')
  @AllowMetatenant('job.metatenant.update')
  async resolve(
    @Param('jobId', ParseIntPipe) jobId: GetJobDto['id'],
    @Body() resolveJobDto: PutJobResolveDto
  ) {
    const found = await this.prisma.job
      .findUniqueOrThrow({
        where: { id: jobId },
        include: {
          files: true,
          runs: true,
        },
      })
      .catch(() => {
        // not founds should be thrown before we get to the handler, but just in case
        throw new NotFoundException(`Job not found: ${jobId}`);
      });
    const [counted] = await this.studentMatchReview.withStudentMatchCounts([found]);
    const job = toGetJobDto(counted);

    if (!job.isStatusChangeable) {
      throw new BadRequestException(`Job is not changeable: ${jobId}`);
    }

    await this.prisma.job.update({
      where: { id: jobId },
      data: { isResolved: resolveJobDto.isResolved },
    });

    return;
  }

  @Get(':jobId/student-match-results')
  @AllowMetatenant('job.metatenant.match-results.read')
  @Authorize('job.match-results.read')
  async getStudentMatchResults(@Param('jobId', ParseIntPipe) jobId: number, @Req() req: Request) {
    // Who may read depends on the job's mode (see AGENTS.md), so the check
    // can't be a route decorator.
    if (!req.job) {
      // Set by the job middleware; fail closed if it ever isn't.
      throw new InternalServerErrorException('No job on the request');
    }
    const isFuzzyBackground = req.job.idMatchingMode === 'id_based_fuzzy_background';
    const session = plainToInstance(GetSessionDataDto, req.user);
    if (isFuzzyBackground && !session.privileges.has('job.match-results.background.read')) {
      throw new ForbiddenException('Forbidden');
    }
    return toGetStudentMatchResultsDto(await this.studentMatchReview.getStudentMatchResults(jobId));
  }

  @Post(':jobId/student-match-results/:correlationId/decisions')
  @AllowMetatenant('job.metatenant.match-results.update')
  @Authorize('job.match-results.update')
  async decideStudentMatch(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Param() { correlationId }: StudentCorrelationIdDto,
    @Body() decision: PostStudentMatchDecisionDto,
    @ReqSession() session: IPassportSession,
    @Req() req: Request
  ) {
    fuzzyJobOrThrow(req);

    let result: Awaited<ReturnType<StudentMatchReviewService['decideStudentMatch']>>;
    try {
      result = await this.studentMatchReview.decideStudentMatch(
        { jobId, correlationId, userId: session.user.id, decision },
        this.prisma
      );
    } catch (err) {
      this.logger.error(
        `student match decision: jobId=${jobId} outcome=FAILED cause=${failureCause(err)}`
      );
      throw new InternalServerErrorException('Failed to save the decision');
    }

    if (result.status === 'ERROR') {
      // No student data in these bodies: the page acts on the code, and
      // refetches on a 409. The message is for generic error display.
      const { code } = result;
      switch (code) {
        case 'not_found':
          throw new NotFoundException({
            statusCode: 404,
            code,
            message: 'This student isn’t in the job.',
          });
        case 'invalid_target':
          throw new BadRequestException({
            statusCode: 400,
            code,
            message: 'This student has no such suggestion.',
          });
        case 'decision_changed':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'This student’s decision has changed since the page loaded.',
          });
        case 'results_changed':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'This student has newer suggestions than the page shows.',
          });
        case 'already_submitted':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'This student’s match has been submitted.',
          });
        default: {
          const unhandled: never = code;
          throw new InternalServerErrorException(`Unhandled decision outcome: ${unhandled}`);
        }
      }
    }
    return toPostStudentMatchDecisionResponseDto(result.data);
  }

  /** Submits saved matches for sending, in a new send run. See AGENTS.md. */
  @Post(':jobId/student-match-results/submit')
  @AllowMetatenant('job.metatenant.match-results.submit')
  @Authorize('job.match-results.submit')
  async submitStudentMatches(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Body() { students }: PostStudentMatchSubmitDto,
    @Req() req: Request
  ) {
    fuzzyJobOrThrow(req);

    let result: Awaited<ReturnType<StudentMatchSubmitService['submit']>>;
    try {
      result = await this.studentMatchSubmit.submit({ jobId, students }, this.prisma);
    } catch (err) {
      this.logger.error(
        `student match submit: jobId=${jobId} outcome=FAILED cause=${failureCause(err)}`
      );
      throw new InternalServerErrorException('Failed to submit the matches');
    }

    if (result.status === 'ERROR') {
      // No student data in these bodies, as for decisions.
      const { code } = result;
      switch (code) {
        case 'full_run_not_done':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'The job’s full run hasn’t succeeded.',
          });
        case 'not_found':
          throw new NotFoundException({
            statusCode: 404,
            code,
            message: 'A student isn’t in the job.',
          });
        // These four add the failing students' positions in the request, so
        // the page can leave those students out and submit the rest. For
        // decision_changed, it shows the reviewer those students again, as
        // refetched. For not_a_match and invalid_school_years, it can also
        // exclude them.
        case 'decision_changed':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'A student’s decision has changed since the page loaded.',
            indices: result.indices,
          });
        case 'already_submitted':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'A student’s match is being or has been sent.',
            indices: result.indices,
          });
        case 'not_a_match':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'A student’s decision isn’t a match.',
            indices: result.indices,
          });
        case 'invalid_school_years':
          throw new ConflictException({
            statusCode: 409,
            code,
            message: 'A student’s match has no valid school years.',
            indices: result.indices,
          });
        default: {
          const unhandled: never = code;
          throw new InternalServerErrorException(`Unhandled submit outcome: ${unhandled}`);
        }
      }
    }
    return toPostStudentMatchSubmitResponseDto(result.data);
  }

  /** Searches IDRS with a reviewer's details. See AGENTS.md. */
  @Post(':jobId/student-match-results/:correlationId/search')
  // A POST because the details are student data, which must stay out of URLs
  // and logs. Nothing is created.
  @HttpCode(200)
  @AllowMetatenant('job.metatenant.match-results.search')
  @Authorize('job.match-results.search')
  async searchStudentMatch(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Param() { correlationId }: StudentCorrelationIdDto,
    @Body() details: StudentSearchDetailsDto,
    @ReqSession() session: IPassportSession,
    @Req() req: Request
  ) {
    const job = fuzzyJobOrThrow(req);

    const startedAt = Date.now();
    const result = await this.studentMatchReview.searchStudentMatch({
      job,
      correlationId,
      details,
    });
    // Ids, counts and safe causes only: no search terms, students or correlation id.
    // The user id records who looked students up.
    const logLine = `student match search: jobId=${jobId} partnerId=${job.partnerId} userId=${
      session.user.id
    } outcome=${result.status === 'SUCCESS' ? 'SUCCESS' : result.code}`;
    const durationMs = Date.now() - startedAt;

    if (result.status === 'SUCCESS') {
      this.logger.log(
        `${logLine} found=${result.data.found} kept=${result.data.students.length} durationMs=${durationMs}`
      );
      return toGetIdrsStudentDto(result.data.students);
    }
    const { code } = result;
    switch (code) {
      case 'not_found':
        this.logger.log(`${logLine} durationMs=${durationMs}`);
        throw new NotFoundException({
          statusCode: 404,
          code,
          message: 'This student isn’t in the job.',
        });
      case 'identity_service_unavailable':
        this.logger.error(`${logLine} durationMs=${durationMs} cause=${result.cause}`);
        throw new BadGatewayException({
          statusCode: 502,
          code,
          message: 'Student search is unavailable. Try again later.',
        });
      default: {
        const unhandled: never = code;
        throw new InternalServerErrorException(`Unhandled search outcome: ${unhandled}`);
      }
    }
  }

  @Get(':jobId/notes')
  @AllowMetatenant('job.metatenant.read')
  async getNotes(@Param('jobId', ParseIntPipe) jobId: number) {
    const notes = await this.prisma.jobNote.findMany({
      where: { jobId },
      include: { createdBy: true, modifiedBy: true },
      orderBy: { createdOn: 'asc' },
    });
    return toGetJobNoteDto(notes);
  }

  @Post(':jobId/notes')
  @AllowMetatenant('job.metatenant.update')
  async createNote(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Body() createNoteDto: PostJobNoteDto
  ) {
    await this.prisma.jobNote.create({
      data: {
        jobId,
        noteText: createNoteDto.noteText,
      },
    });
    return;
  }

  @Put(':jobId/notes/:noteId')
  @AllowMetatenant('job.metatenant.update')
  async updateNote(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Param('noteId', ParseIntPipe) noteId: number,
    @Body() updateNoteDto: PutJobNoteDto
  ) {
    try {
      await this.prisma.jobNote.update({
        where: { id: noteId, jobId },
        data: { noteText: updateNoteDto.noteText },
      });
    } catch (error) {
      // this could occur if the note ID and job ID don't line up.
      this.logger.error(`Error updating note ${noteId} for job ${jobId}: ${error}`);
      throw new NotFoundException(`Note not found: ${noteId} for job ${jobId}`);
    }
    return;
  }

  @Delete(':jobId/notes/:noteId')
  @AllowMetatenant('job.metatenant.update')
  async deleteNote(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Param('noteId', ParseIntPipe) noteId: number
  ) {
    try {
      await this.prisma.jobNote.delete({
        where: { id: noteId, jobId },
      });
    } catch (error) {
      // most likely note ID and job ID don't line up.
      this.logger.error(`Error deleting note ${noteId} for job ${jobId}: ${error}`);
      throw new NotFoundException(`Note not found: ${noteId} for job ${jobId}`);
    }
    return;
  }
}
