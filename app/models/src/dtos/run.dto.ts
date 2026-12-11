import { Expose, Transform, Type } from 'class-transformer';
import { DtoGetBase, GetDto } from '../utils/get-base.dto';
import { Prisma, Run, RunKind, RunStatus } from '@prisma/client';
import { makeSerializer } from '../utils';
import { IsOptional } from 'class-validator';
export class GetRunDto
  extends DtoGetBase
  implements
    GetDto<
      Omit<Run, 'unmatchedStudentsInfo'> & {
        unmatchedStudentsInfo: UnmatchedStudentsInfoDto | null;
      },
      'displayName'
    >
{
  @Expose()
  id: number;

  @Expose()
  jobId: number;

  @Expose()
  status: RunStatus;

  @Expose()
  summary: Prisma.JsonValue | null;

  @Expose()
  @Type(() => UnmatchedStudentsInfoDto)
  unmatchedStudentsInfo: UnmatchedStudentsInfoDto | null;

  @Expose()
  kind: RunKind;

  /**
   * Whether the run recorded the ECS task its executor logs are found by, without exposing the
   * ARN. Runs from before the task was recorded, local runs and runs that failed to launch
   * have none. As with GetJobDto.isApiInitiated, the ARN is gone after serialization, so reuse
   * the computed value.
   */
  @Expose()
  @Transform(({ obj }) => !!obj.ecsTaskArn || !!obj.hasEcsTask)
  hasEcsTask: boolean;

  /** Whether the run has reached a final status. */
  get isComplete() {
    return this.status === 'success' || this.status === 'error';
  }

  //not exposed
  ecsTaskArn: string | null;
  taskSize: string | null;
}

export class UnmatchedStudentsInfoDto {
  @Expose()
  name: string;

  @Expose()
  type: string;

  @Expose()
  @IsOptional()
  count?: number;
}
export class GetRunUpdateDto {
  @Expose()
  status: string;

  @Expose()
  action: string;

  @Expose()
  @Type(() => Date)
  receivedAt: Date;
}
export const toGetRunUpdateDto = makeSerializer<GetRunUpdateDto>(GetRunUpdateDto);
