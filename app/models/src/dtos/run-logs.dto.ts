import { Expose, Type } from 'class-transformer';
import { makeSerializer } from '../utils';

export class GetRunLogEventDto {
  @Expose()
  timestamp: number | null;

  @Expose()
  message: string;
}

export class GetRunLogsDto {
  @Expose()
  @Type(() => GetRunLogEventDto)
  events: GetRunLogEventDto[];

  // Pass back as `cursor` to check for more lines. Null only if CloudWatch gave
  // no position to resume from.
  @Expose()
  nextCursor: string | null;
}

export const toGetRunLogsDto = makeSerializer<GetRunLogsDto>(GetRunLogsDto);
