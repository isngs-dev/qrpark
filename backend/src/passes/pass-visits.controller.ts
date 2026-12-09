import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { MAX_CANCEL_REASON } from './pass-rules';
import { PassVisitsService, VISIT_STATES } from './pass-visits.service';

/** PASS-3: pass visits in the Admin Portal (docs/api.md, "Admin: pass visits"). ADMIN only. */

class VisitsQuery {
  @IsOptional() @IsIn(VISIT_STATES as unknown as string[]) state?: string;
  @IsOptional() @IsString() @MaxLength(10) from?: string;
  @IsOptional() @IsString() @MaxLength(10) to?: string;
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @Matches(/^[0-9]{1,6}$/) page?: string;
}

class CloseVisitDto {
  @IsString({ message: 'reason must be text' }) @MaxLength(MAX_CANCEL_REASON * 4) reason!: string;
}

@Controller('admin/pass-visits')
export class PassVisitsController {
  constructor(private readonly visits: PassVisitsService) {}

  @Roles('ADMIN')
  @Get()
  list(@Query() q: VisitsQuery) {
    return this.visits.list(q);
  }

  @Roles('ADMIN')
  @Post(':id/close')
  @HttpCode(200)
  close(@Param('id') id: string, @Body() body: CloseVisitDto, @CurrentActor() actor: Actor) {
    return this.visits.close(id, body.reason, actor.id);
  }
}
