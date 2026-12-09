import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { AttentionService, MAX_NOTE } from './attention.service';

/** TRANSFER-1: payments needing attention (docs/api.md, "Admin: payments needing attention"). ADMIN only. */

class AttentionQuery {
  @IsOptional() @IsIn(['open', 'handled', 'all'], { message: 'state must be open, handled or all' })
  state?: 'open' | 'handled' | 'all';
}

class HandledDto {
  @IsOptional() @IsString({ message: 'note must be text' }) @MaxLength(MAX_NOTE, { message: `note must be at most ${MAX_NOTE} characters` })
  note?: string;
}

@Controller('admin/payments')
export class AttentionController {
  constructor(private readonly attention: AttentionService) {}

  @Roles('ADMIN')
  @Get('attention')
  list(@Query() q: AttentionQuery) {
    return this.attention.list(q.state ?? 'open');
  }

  @Roles('ADMIN')
  @Post(':id/attention-handled')
  @HttpCode(200)
  handled(@Param('id') id: string, @Body() body: HandledDto, @CurrentActor() actor: Actor) {
    return this.attention.markHandled(id, body?.note, actor.id);
  }
}
