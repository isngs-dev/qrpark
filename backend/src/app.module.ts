import { Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_PIPE } from '@nestjs/core';
import { CoreModule } from './core.module';
import { HealthController } from './health.controller';
import { AuthModule } from './auth/auth.module';
import { AuthGuard } from './auth/auth.guard';
import { ConfigController } from './config/config.controller';
import { ConfigService as SiteConfigService } from './config/config.service';
import { UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';
import { LockService } from './lock/lock.service';
import { HttpPaystackGateway, PaystackGateway } from './paystack/paystack.gateway';
import { HttpPaystackTerminalGateway, PaystackTerminalGateway } from './paystack/terminal.gateway';
import { PaystackController } from './paystack/paystack.controller';
import { assertPaystackTestKey } from './paystack/verdicts';
import { GatewayRegistry } from './gateways/payment-gateway';
import { assertPaymentConfig } from './gateways/payment-config';
import { assertTerminalConfig } from './gateways/terminal-config';
import { MonnifyGateway } from './monnify/monnify.gateway';
import { MonnifyController } from './monnify/monnify.controller';
import { AttentionController } from './payments/attention.controller';
import { AttentionService } from './payments/attention.service';
import { PublicThrottle } from './monnify/public-throttle';
import { PaymentsController } from './payments/payments.controller';
import { PaymentsService } from './payments/payments.service';
import { TerminalPaymentsService } from './payments/terminal-payments.service';
import { SettlementService } from './payments/settlement.service';
import { ReconciliationService } from './jobs/reconciliation.service';
import { TicketIssuer } from './tickets/ticket-issuer';
import { TicketsController } from './tickets/tickets.controller';
import { TicketsService } from './tickets/tickets.service';
import { ScanStore } from './scans/scan-store';
import { GateScansController, ScansController } from './scans/scans.controller';
import { PassGateStore } from './scans/pass-gate-store';
import { ScansService } from './scans/scans.service';
import { ReportsController } from './reports/reports.controller';
import { ReportsService } from './reports/reports.service';
import { PassesController } from './passes/passes.controller';
import { PassesService } from './passes/passes.service';
import { PassVisitsController } from './passes/pass-visits.controller';
import { PassVisitsService } from './passes/pass-visits.service';
import { ReceiptStore } from './passes/receipt-store';
import { PassLinksService } from './passes/pass-links.service';
import { PassPayService } from './passes/pass-pay.service';
import { PassDeskService } from './passes/pass-desk.service';
import { MailTestService } from './mail/mail-test.service';
import { MailTestController } from './mail/mail-test.controller';
import { PassPayController } from './passes/pass-pay.controller';
import { MailService } from './mail/mail.service';
import { ReceiptMailService } from './mail/receipt-mail.service';
import { ReminderMailService } from './mail/reminder-mail.service';
import { ToutController } from './tout/tout.controller';
import { ToutService } from './tout/tout.service';
import { SendGridEventsController } from './mail/sendgrid-events.controller';
import { envFileOptions } from './config/test-run';

@Module({
  // PASS-2b rule 7: no .env file is read in a test run (config/test-run.ts).
  imports: [ConfigModule.forRoot(envFileOptions(process.env)), CoreModule, AuthModule],
  controllers: [
    HealthController,
    ConfigController,
    UsersController,
    PaymentsController,
    MonnifyController,
    AttentionController,
    PaystackController,
    TicketsController,
    ScansController,
    GateScansController,
    ReportsController,
    PassesController,
    PassVisitsController,
    ToutController,
    MailTestController,
    PassPayController,
    SendGridEventsController,
  ],
  providers: [
    ReportsService,
    SiteConfigService,
    UsersService,
    LockService,
    // Test keys only until go-live: any key but sk_test_ stops the app from starting.
    {
      provide: PaystackGateway,
      useFactory: () => {
        assertPaystackTestKey(process.env.PAYSTACK_SECRET_KEY);
        return new HttpPaystackGateway();
      },
    },
    // PAY-2: an invalid PAYMENT_PROVIDER, a non-sandbox Monnify key, or
    // monnify without its keys stops the app from starting.
    {
      provide: MonnifyGateway,
      useFactory: () => {
        assertPaymentConfig(process.env);
        return new MonnifyGateway();
      },
    },
    // TERM-1: a terminal key that is not a restricted key of the server's own mode stops the app from starting.
    {
      provide: PaystackTerminalGateway,
      useFactory: () => {
        assertTerminalConfig(process.env);
        return new HttpPaystackTerminalGateway();
      },
    },
    GatewayRegistry,
    PublicThrottle,
    SettlementService,
    AttentionService,
    PaymentsService,
    TerminalPaymentsService,
    ReconciliationService,
    TicketIssuer,
    TicketsService,
    ScanStore,
    PassGateStore,
    ScansService,
    ReceiptStore,
    PassesService,
    PassVisitsService,
    PassLinksService,
    PassPayService,
    PassDeskService,
    MailService,
    MailTestService,
    ReceiptMailService,
    ReminderMailService,
    ToutService,
    // Every endpoint is authenticated and role-checked unless it opts out
    // with @Public(). Enforced here, not in any client.
    { provide: APP_GUARD, useClass: AuthGuard },
    {
      provide: APP_PIPE,
      useValue: new ValidationPipe({
        // Unknown fields are refused, not ignored: a mistyped "price" must
        // not look like a successful edit, and a client-sent timestamp never
        // reaches a service.
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    },
  ],
})
export class AppModule {}
