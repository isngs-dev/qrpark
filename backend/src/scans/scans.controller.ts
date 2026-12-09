import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { deviceRef } from '../device-id';
import { ScansService } from './scans.service';

/**
 * Validation messages name the field, never its value: nothing in a 400
 * here echoes the scanned token.
 */
class ScanDto {
  @IsString({ message: 'token must be text' })
  @MaxLength(2048, { message: 'token is too long' })
  token!: string;
}

/** Exit validation and the read-only check. See docs/api.md, "Scans". */
@Controller('tickets')
export class ScansController {
  constructor(private readonly scans: ScansService) {}

  @Roles('EXIT_OPERATOR')
  @Post('validate')
  @HttpCode(200)
  validate(@Body() body: ScanDto, @Headers('x-device-id') device: string | undefined, @CurrentActor() actor: Actor) {
    return this.scans.validate(actor, body.token, deviceRef(device));
  }

  @Roles('ENTRY_OPERATOR', 'PAYMENT_OPERATOR', 'EXIT_OPERATOR')
  @Post('check')
  @HttpCode(200)
  check(@Body() body: ScanDto, @Headers('x-device-id') device: string | undefined, @CurrentActor() actor: Actor) {
    return this.scans.check(actor, body.token, deviceRef(device));
  }
}

/**
 * PASS-3: the gates, for the PASS-3 app only (docs/api.md, "Scans: gates").
 * A ticket gets exactly the answer of /tickets/validate and /tickets/check
 * (the same service methods); a pass is scanned in, out or checked. The old
 * endpoints above answer a pass PASS_NEEDS_NEW_APP and change nothing.
 */
@Controller('scans')
export class GateScansController {
  constructor(private readonly scans: ScansService) {}

  @Roles('ENTRY_OPERATOR')
  @Post('entry')
  @HttpCode(200)
  entry(@Body() body: ScanDto, @Headers('x-device-id') device: string | undefined, @CurrentActor() actor: Actor) {
    return this.scans.entry(actor, body.token, deviceRef(device));
  }

  @Roles('EXIT_OPERATOR')
  @Post('exit')
  @HttpCode(200)
  exit(@Body() body: ScanDto, @Headers('x-device-id') device: string | undefined, @CurrentActor() actor: Actor) {
    return this.scans.validate(actor, body.token, deviceRef(device), 'gates');
  }

  @Roles('ENTRY_OPERATOR', 'PAYMENT_OPERATOR', 'EXIT_OPERATOR')
  @Post('check')
  @HttpCode(200)
  check(@Body() body: ScanDto, @Headers('x-device-id') device: string | undefined, @CurrentActor() actor: Actor) {
    return this.scans.check(actor, body.token, deviceRef(device), 'gates');
  }
}
