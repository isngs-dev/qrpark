import { Body, Controller, Get, Headers, HttpCode, Post } from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { DEVICE_ID } from '../device-id';
import { MailTestService, TEST_SAMPLES, type TestSample } from './mail-test.service';

class MailTestDto {
  @IsString() @MaxLength(254) to!: string;
  /** PASS-4: TEST (default) or REMINDER (the reminder text with sample data). */
  @IsOptional() @IsIn(TEST_SAMPLES) sample?: TestSample;
}

/** PASS-2c: the admin's test email (Settings). ADMIN only. */
@Controller('admin/mail')
export class MailTestController {
  constructor(private readonly tests: MailTestService) {}

  @Roles('ADMIN')
  @Get('test')
  status() {
    return this.tests.status();
  }

  @Roles('ADMIN')
  @Post('test')
  @HttpCode(200)
  send(@Body() body: MailTestDto, @CurrentActor() actor: Actor, @Headers('x-device-id') device: string | undefined) {
    return this.tests.send(body.to, actor.id, typeof device === 'string' && DEVICE_ID.test(device) ? device : 'admin-portal', body.sample ?? 'TEST');
  }
}
