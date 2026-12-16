import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Allow, IsInt, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { TOUT_MAX_REASON } from './tout-rules';
import { ToutService } from './tout.service';

/** TOUT-1: "Cash (Tout)" in the Admin Portal (docs/api.md, "Admin: cash (Tout)"). ADMIN only, every route. */

class DaysQuery {
  @IsOptional() @IsString() @MaxLength(10) from?: string;
  @IsOptional() @IsString() @MaxLength(10) to?: string;
}

class DayQuery {
  @IsOptional() @IsString() @MaxLength(10) date?: string;
}

class MonthsQuery {
  @IsOptional() @IsString() @MaxLength(4) year?: string;
}

class SettingsDto {
  @IsOptional() @IsInt({ message: 'batchSize is a whole number' }) batchSize?: number;
  @IsOptional() @IsInt({ message: 'warnLeft is a whole number' }) warnLeft?: number;
  /** TOUT-3: refused by the service with a message (pass cash is never counted); kept here so the message is ours. */
  @Allow() includePassCash?: unknown;
}

class StartBatchDto {
  @IsOptional() @IsInt({ message: 'size is a whole number' }) size?: number;
  @IsString() @MinLength(1) @MaxLength(100) idempotencyKey!: string;
}

class SizeDto {
  @IsInt({ message: 'size is a whole number' }) size!: number;
}

class UndoDto {
  @IsString({ message: 'reason must be text' }) @MaxLength(TOUT_MAX_REASON * 4) reason!: string;
}

@Controller('admin/tout')
export class ToutController {
  constructor(private readonly tout: ToutService) {}

  @Roles('ADMIN')
  @Get()
  overview() {
    return this.tout.overview();
  }

  @Roles('ADMIN')
  @Get('days')
  days(@Query() q: DaysQuery) {
    return this.tout.days(q);
  }

  @Roles('ADMIN')
  @Get('day')
  day(@Query() q: DayQuery) {
    return this.tout.day(q);
  }

  @Roles('ADMIN')
  @Get('months')
  months(@Query() q: MonthsQuery) {
    return this.tout.months(q);
  }

  @Roles('ADMIN')
  @Get('batches')
  batches() {
    return this.tout.batches();
  }

  @Roles('ADMIN')
  @Patch('settings')
  settings(@Body() body: SettingsDto, @CurrentActor() actor: Actor) {
    return this.tout.updateSettings(body, actor.id);
  }

  @Roles('ADMIN')
  @Post('batches')
  async start(@Body() body: StartBatchDto, @CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response) {
    const out = await this.tout.startBatch(body, actor.id);
    res.status(out.created ? 201 : 200);
    return out.batch;
  }

  @Roles('ADMIN')
  @Patch('batches/:seq')
  size(@Param('seq', ParseIntPipe) seq: number, @Body() body: SizeDto, @CurrentActor() actor: Actor) {
    return this.tout.correctSize(seq, body.size, actor.id);
  }

  @Roles('ADMIN')
  @Post('batches/:seq/handed-over')
  @HttpCode(200)
  handedOver(@Param('seq', ParseIntPipe) seq: number, @CurrentActor() actor: Actor) {
    return this.tout.markHandedOver(seq, actor.id);
  }

  @Roles('ADMIN')
  @Post('batches/:seq/handed-over/undo')
  @HttpCode(200)
  undo(@Param('seq', ParseIntPipe) seq: number, @Body() body: UndoDto, @CurrentActor() actor: Actor) {
    return this.tout.undoHandedOver(seq, body.reason, actor.id);
  }
}
