import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type { AppEnv } from '../../config/env.validation';
import { tNotify } from '../../i18n/notify.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  accountTypeLabel,
  EMAIL_BRAND,
  renderBrandedEmailHtml,
  type EmailDetailRow,
  type EmailNextStep,
} from './email-layout';
import {
  filterReceiverOnlyEmails,
  receiverExceptionKindLabel,
} from './receiver-email.util';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private transporter: Transporter | null = null;

  constructor(
    private readonly config: ConfigService<AppEnv, true>,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /** Resolve human-readable CLOX Job ID (`JOB-26-00017`), falling back to short UUID if DB unavailable. */
  private async resolveJobRef(jobId: string, provided?: string | null): Promise<string> {
    if (provided?.trim()) return provided.trim();
    if (this.prisma && typeof this.prisma.isConnected === 'function' && this.prisma.isConnected()) {
      try {
        const row = await this.prisma.job.findUnique({
          where: { id: jobId },
          select: { refCode: true },
        });
        if (row?.refCode) return row.refCode;
      } catch {
        // Non-blocking fallback
      }
    }
    return jobId.slice(0, 8);
  }

  /** Resolve human-readable CLOX Account ID (`SND-`/`CAR-`/`DRV-`/`STM-`/`BDE-`/`ADM-`) by email. */
  private async resolveAccountRefByEmail(
    email: string,
    provided?: string | null,
  ): Promise<string | null> {
    if (provided?.trim()) return provided.trim();
    const clean = email?.trim();
    if (!clean) return null;
    if (this.prisma && typeof this.prisma.isConnected === 'function' && this.prisma.isConnected()) {
      try {
        const admin = await this.prisma.adminUser.findUnique({
          where: { email: clean },
          select: { refCode: true },
        });
        if (admin?.refCode) return admin.refCode;
        const user = await this.prisma.user.findUnique({
          where: { email: clean },
          include: {
            driver: { select: { refCode: true } },
            company: { select: { refCode: true } },
          },
        });
        if (user?.driver?.refCode) return user.driver.refCode;
        if (user?.company?.refCode) return user.company.refCode;
      } catch {
        // Non-blocking fallback
      }
    }
    return null;
  }

  private getTransporter(): Transporter | null {
    if (this.transporter) {
      return this.transporter;
    }
    const user = this.config.get('SMTP_USER', { infer: true });
    const pass = this.config.get('SMTP_PASS', { infer: true });

    if (!user || !pass) {
      return null;
    }

    this.transporter = nodemailer.createTransport({
      host: this.config.get('SMTP_HOST', { infer: true }),
      port: this.config.get('SMTP_PORT', { infer: true }),
      secure: this.config.get('SMTP_SECURE', { infer: true }),
      auth: { user, pass },
      // Bound hangs so trip location / POD flows are not blocked for minutes.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });

    return this.transporter;
  }

  private fromAddress(): string {
    return (
      this.config.get('MAIL_FROM', { infer: true }) ||
      this.config.get('SMTP_USER', { infer: true }) ||
      'CLOX <noreply@clox.com.au>'
    );
  }

  /** App UI base (login, invites, onboarding). Trailing slash stripped. */
  private adminAppUrl(): string {
    const raw = this.config.get('ADMIN_APP_URL', { infer: true });
    return String(raw ?? 'http://localhost:5174').replace(/\/$/, '');
  }

  /** Marketing / public site — optional; never hardcode production hosts in templates. */
  private publicSiteUrl(): string | null {
    const raw = this.config.get('PUBLIC_SITE_URL', { infer: true });
    if (!raw?.trim()) return null;
    return raw.replace(/\/$/, '');
  }

  private exploreCta(): { label: string; href: string } {
    const publicUrl = this.publicSiteUrl();
    if (publicUrl) {
      return { label: 'Explore CLOX →', href: publicUrl };
    }
    return { label: 'Open CLOX →', href: `${this.adminAppUrl()}/login` };
  }

  private loginCta(): { label: string; href: string } {
    return { label: 'Sign in to CLOX →', href: `${this.adminAppUrl()}/login` };
  }

  /**
   * Deep-link via login with intended mailbox + return path.
   * `switch=1` clears a wrong-role browser session (e.g. Super Admin testing).
   */
  private signInContinueUrl(email: string, nextPath: string): string {
    const params = new URLSearchParams({
      email: email.trim().toLowerCase(),
      next: nextPath.startsWith('/') ? nextPath : `/${nextPath}`,
      switch: '1',
    });
    return `${this.adminAppUrl()}/login?${params.toString()}`;
  }

  async sendMail(params: {
    to: string;
    subject: string;
    text: string;
    html?: string;
    cc?: string;
    attachments?: Array<{
      filename: string;
      content: Buffer;
      contentType?: string;
    }>;
  }) {
    const transporter = this.getTransporter();
    if (!transporter) {
      this.logger.warn(
        `SMTP not configured — skipped email to ${params.to}: ${params.subject}`,
      );
      return { skipped: true as const };
    }

    const info = await transporter.sendMail({
      from: this.fromAddress(),
      to: params.to,
      cc: params.cc,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: (params.attachments ?? []).map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType ?? 'application/pdf',
      })),
    });

    this.logger.log(
      `Email sent to ${params.to}: ${params.subject} (${info.response ?? 'ok'})${
        params.attachments?.length
          ? ` · ${params.attachments.length} attachment(s)`
          : ''
      }`,
    );

    return { skipped: false as const };
  }

  private sendBranded(params: {
    to: string;
    subject: string;
    text: string;
    eyebrow: string;
    title: string;
    intro: string;
    details?: EmailDetailRow[];
    nextSteps?: EmailNextStep[];
    cta?: { label: string; href: string };
    cc?: string;
    attachments?: Array<{
      filename: string;
      content: Buffer;
      contentType?: string;
    }>;
  }) {
    const html = renderBrandedEmailHtml({
      eyebrow: params.eyebrow,
      title: params.title,
      intro: params.intro,
      details: params.details,
      nextSteps: params.nextSteps,
      cta: params.cta,
      publicSiteUrl: this.publicSiteUrl(),
      supportEmail: EMAIL_BRAND.supportEmail,
    });
    return this.sendMail({
      to: params.to,
      cc: params.cc,
      subject: params.subject,
      text: params.text,
      html,
      attachments: params.attachments,
    });
  }

  private async sendBrandedSafe(
    params: Parameters<NotificationsService['sendBranded']>[0],
  ): Promise<{ skipped: boolean; error?: string }> {
    try {
      return await this.sendBranded(params);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Email delivery failed for ${params.to} (${params.subject}): ${message}`,
      );
      return { skipped: true, error: message };
    }
  }

  async sendOtpEmail(params: {
    to: string;
    code: string;
    ttlMinutes: number;
    /** Platform or admin role for account-type line. */
    accountType?: string;
    locale?: string | null;
  }) {
    const locale = params.locale;
    const typeLabel = params.accountType
      ? accountTypeLabel(params.accountType)
      : undefined;
    const subject = tNotify(locale, 'otp.subject');
    const accountTypeLabelText = tNotify(locale, 'otp.accountType');
    const text = [
      tNotify(locale, 'otp.title'),
      '',
      `Code: ${params.code}`,
      `Expires in ${params.ttlMinutes} minutes.`,
      typeLabel ? `${accountTypeLabelText}: ${typeLabel}` : undefined,
      `Email: ${params.to}`,
      '',
      `Sign in: ${this.loginCta().href}`,
      '',
      tNotify(locale, 'otp.ignore'),
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: tNotify(locale, 'otp.eyebrow'),
      title: tNotify(locale, 'otp.title'),
      intro: tNotify(locale, 'otp.intro', { ttlMinutes: params.ttlMinutes }),
      details: [
        { label: 'Code', value: params.code },
        ...(typeLabel ? [{ label: accountTypeLabelText, value: typeLabel }] : []),
        { label: 'Email', value: params.to },
        { label: 'Expires', value: `${params.ttlMinutes} minutes` },
      ],
      cta: this.loginCta(),
    });
  }

  async notifyLeadSubmitted(params: {
    type: string;
    leadId: string;
    email: string;
    companyName?: string | null;
    locale?: string | null;
  }) {
    const investNotify = this.config.get('INVEST_NOTIFY_EMAIL', { infer: true });
    const submitter = params.email.trim().toLowerCase();
    const cc =
      params.type === 'INVESTOR' &&
      investNotify &&
      investNotify.toLowerCase() !== submitter
        ? investNotify
        : undefined;

    const locale = params.locale;
    const typeLabel = accountTypeLabel(params.type);
    const accountTypeLabelText = tNotify(locale, 'lead.welcome.accountType');
    const subject = tNotify(locale, 'lead.welcome.subject', { type: typeLabel });
    const text = [
      tNotify(locale, 'lead.welcome.thanks'),
      `${accountTypeLabelText}: ${typeLabel}`,
      `Reference: ${params.leadId}`,
      `Email: ${params.email}`,
      params.companyName ? `Company / Name: ${params.companyName}` : undefined,
      '',
      tNotify(locale, 'lead.welcome.nextReview'),
      this.publicSiteUrl() ? `Explore CLOX: ${this.publicSiteUrl()}` : undefined,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.email,
      cc,
      subject,
      text,
      eyebrow: tNotify(locale, 'lead.welcome.eyebrow'),
      title: tNotify(locale, 'lead.welcome.title'),
      intro: tNotify(locale, 'lead.welcome.body'),
      details: [
        { label: accountTypeLabelText, value: typeLabel },
        { label: 'Reference', value: params.leadId },
        ...(params.companyName
          ? [{ label: 'Company / Name', value: params.companyName }]
          : []),
        { label: 'Email', value: params.email },
      ],
      nextSteps: [
        {
          title: 'Team review',
          body: tNotify(locale, 'lead.welcome.nextReview'),
        },
        {
          title: 'Be ready',
          body: 'Have your ABN and any relevant compliance documents ready when onboarding begins.',
        },
        {
          title: 'Stay updated',
          body: 'We will email you about important updates and next steps.',
        },
      ],
      cta: this.exploreCta(),
    });
  }

  async sendRegistrationConfirmation(params: {
    to: string;
    name: string;
    accountType: 'SENDER' | 'TRANSPORT_COMPANY';
    refCode?: string | null;
  }) {
    const typeLabel = accountTypeLabel(params.accountType);
    const cloxId = await this.resolveAccountRefByEmail(params.to, params.refCode);
    const subject = `Welcome to CLOX — ${typeLabel}`;
    const login = this.loginCta();
    const text = [
      'Welcome to CLOX!',
      '',
      `Thank you for registering as a ${typeLabel}. Your details have been received.`,
      ...(cloxId ? [`CLOX ID: ${cloxId}`] : []),
      `Account type: ${typeLabel}`,
      `Company / Name: ${params.name}`,
      `Email: ${params.to}`,
      '',
      'Sign in with a one-time code (OTP) to continue onboarding:',
      login.href,
      '',
      `Questions: ${EMAIL_BRAND.supportEmail}`,
    ].join('\n');

    const nextSteps: EmailNextStep[] =
      params.accountType === 'TRANSPORT_COMPANY'
        ? [
            {
              title: 'Sign in',
              body: 'Request a one-time code with this email and continue carrier onboarding.',
            },
            {
              title: 'Be ready',
              body: 'Keep your ABN, Public Liability insurance evidence, and vehicle compliance documents ready.',
            },
            {
              title: 'Ops review',
              body: 'After you submit for review, our team verifies documents before you can bid.',
            },
          ]
        : [
            {
              title: 'Sign in',
              body: 'Request a one-time code with this email and continue sender onboarding.',
            },
            {
              title: 'Complete profile',
              body: 'Choose account type, invoice details, and upload verification documents.',
            },
            {
              title: 'Ops review',
              body: 'Our team reviews your case before payment and booking access.',
            },
          ];

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Registration confirmation',
      title: 'Welcome to CLOX!',
      intro: `Thank you for registering as a ${typeLabel}. Your details have been received — sign in to continue onboarding.`,
      details: [
        ...(cloxId ? [{ label: 'CLOX ID', value: cloxId }] : []),
        { label: 'Account type', value: typeLabel },
        { label: 'Company / Name', value: params.name },
        { label: 'Email', value: params.to },
      ],
      nextSteps,
      cta: login,
    });
  }

  async sendDriverInviteEmail(params: {
    to: string;
    driverName: string;
    companyName: string;
    inviteUrl: string;
    expiresHours: number;
    refCode?: string | null;
  }) {
    const cloxId = await this.resolveAccountRefByEmail(params.to, params.refCode);
    const subject = `CLOX driver invite — ${params.companyName}`;
    const text = [
      `Hi ${params.driverName},`,
      '',
      `${params.companyName} invited you to join CLOX as a Driver.`,
      ...(cloxId ? [`CLOX ID: ${cloxId}`] : []),
      `Account type: Driver`,
      `Accept invite: ${params.inviteUrl}`,
      `This link expires in ${params.expiresHours} hours.`,
      '',
      'After accepting, sign in with a one-time code (OTP) emailed to you.',
    ].join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Driver invite',
      title: 'You are invited to CLOX',
      intro: `${params.companyName} invited you to join CLOX as a driver. Accept the invite to create your account.`,
      details: [
        ...(cloxId ? [{ label: 'CLOX ID', value: cloxId }] : []),
        { label: 'Account type', value: accountTypeLabel('DRIVER') },
        { label: 'Carrier', value: params.companyName },
        { label: 'Driver name', value: params.driverName },
        { label: 'Email', value: params.to },
        { label: 'Link expires', value: `${params.expiresHours} hours` },
      ],
      nextSteps: [
        {
          title: 'Accept invite',
          body: 'Open the secure link below to accept (single-use).',
        },
        {
          title: 'Sign in with OTP',
          body: 'After accepting, request a one-time code sent to this email.',
        },
        {
          title: 'Complete documents',
          body: 'Upload licence / ID documents so your carrier can activate you for trips.',
        },
      ],
      cta: { label: 'Accept invite →', href: params.inviteUrl },
    });
  }

  /**
   * Ops approved KYB/KYC — notify company contact(s).
   * Carrier → bid-eligible; Sender → pending payment setup.
   */
  async sendComplianceApprovedEmail(params: {
    to: string;
    companyName: string;
    companyType: 'CARRIER' | 'SENDER';
    companyStatus: string;
    caseType: string;
    decisionNote?: string | null;
  }) {
    const accountType =
      params.companyType === 'CARRIER'
        ? accountTypeLabel('TRANSPORT_COMPANY')
        : accountTypeLabel('SENDER');
    const isCarrier = params.companyType === 'CARRIER';
    const continueHref = this.signInContinueUrl(
      params.to,
      isCarrier ? '/market' : '/jobs',
    );
    const cta = {
      label: isCarrier ? 'Open job board →' : 'Publish your job →',
      href: continueHref,
    };
    const subject = isCarrier
      ? 'CLOX — your carrier account is approved'
      : 'CLOX — your sender account is approved';
    const intro = isCarrier
      ? 'Good news — our team has approved your compliance documents. Your carrier company is now bid-eligible on CLOX.'
      : 'Good news — our team has approved your compliance documents. You can now publish jobs to the marketplace (add a payment card on /account before accepting a bid).';

    const details: EmailDetailRow[] = [
      { label: 'Account type', value: accountType },
      { label: 'Company / Name', value: params.companyName },
      { label: 'Email', value: params.to },
      { label: 'Case type', value: params.caseType },
      { label: 'Company status', value: params.companyStatus },
    ];
    if (params.decisionNote?.trim()) {
      details.push({ label: 'Ops note', value: params.decisionNote.trim() });
    }

    const nextSteps: EmailNextStep[] = isCarrier
      ? [
          {
            title: 'Sign in',
            body: 'Sign in with a one-time code using this email.',
          },
          {
            title: 'Browse jobs',
            body: 'You can now view the market board and submit bids on open loads.',
          },
          {
            title: 'Keep docs current',
            body: 'Maintain insurance and RWC validity — expired documents can suspend bidding.',
          },
        ]
      : [
          {
            title: 'Sign in',
            body: 'Sign in with a one-time code using this email.',
          },
          {
            title: 'Publish jobs',
            body: 'Open Jobs and publish any draft waiting for verification — carriers only see jobs after you publish.',
          },
          {
            title: 'Payment setup',
            body: 'Add a card under Account before you accept a bid (Model A — pay on accept).',
          },
        ];

    const text = [
      subject,
      '',
      intro,
      `Account type: ${accountType}`,
      `Company / Name: ${params.companyName}`,
      `Email: ${params.to}`,
      `Case type: ${params.caseType}`,
      `Company status: ${params.companyStatus}`,
      params.decisionNote?.trim() ? `Ops note: ${params.decisionNote.trim()}` : undefined,
      '',
      `${cta.label.replace(/→/g, '').trim()}: ${cta.href}`,
      '',
      `Questions: ${EMAIL_BRAND.supportEmail}`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Compliance approved',
      title: 'You are approved on CLOX',
      intro,
      details,
      nextSteps,
      cta,
    });
  }

  /** Ops requested more documents / clarification (INFO_REQUESTED). */
  async sendComplianceInfoRequestedEmail(params: {
    to: string;
    companyName: string;
    companyType: 'CARRIER' | 'SENDER';
    caseType: string;
    decisionNote?: string | null;
  }) {
    const accountType =
      params.companyType === 'CARRIER'
        ? accountTypeLabel('TRANSPORT_COMPANY')
        : accountTypeLabel('SENDER');
    const isCarrier = params.companyType === 'CARRIER';
    const continueHref = this.signInContinueUrl(
      params.to,
      isCarrier ? '/carrier/onboarding' : '/sender/onboarding',
    );
    const docsHref = this.signInContinueUrl(params.to, '/documents/upload');
    const note = params.decisionNote?.trim();
    const subject = 'CLOX — more information needed for your compliance review';
    const intro = note
      ? 'Our compliance team reviewed your submission and needs additional information before we can approve your account. Please see the Ops note below and upload the requested documents.'
      : 'Our compliance team reviewed your submission and needs additional information before we can approve your account. Please sign in, upload the requested documents, and re-submit for review.';

    const details: EmailDetailRow[] = [
      { label: 'Account type', value: accountType },
      { label: 'Company / Name', value: params.companyName },
      { label: 'Email', value: params.to },
      { label: 'Case type', value: params.caseType },
      { label: 'Company status', value: 'INFO_REQUESTED' },
    ];
    if (note) {
      details.push({ label: 'What Ops needs', value: note });
    }

    const text = [
      subject,
      '',
      intro,
      `Account type: ${accountType}`,
      `Company / Name: ${params.companyName}`,
      `Email: ${params.to}`,
      `Case type: ${params.caseType}`,
      'Company status: INFO_REQUESTED',
      note ? `What Ops needs: ${note}` : undefined,
      '',
      `Upload documents: ${docsHref}`,
      `Continue onboarding: ${continueHref}`,
      '',
      `Questions: ${EMAIL_BRAND.supportEmail}`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Action required',
      title: 'More information needed',
      intro,
      details,
      nextSteps: [
        {
          title: 'Read the Ops note',
          body: note
            ? 'Follow the request in “What Ops needs” carefully — incomplete replies delay approval.'
            : 'Sign in to see any notes on your compliance case, then prepare the missing documents.',
        },
        {
          title: 'Upload documents',
          body: 'Use Upload & submit to add the requested files (documents or images).',
        },
        {
          title: 'Re-submit for review',
          body: isCarrier
            ? 'Return to carrier onboarding and submit your compliance case again when ready.'
            : 'Return to sender onboarding and submit your compliance case again when ready.',
        },
      ],
      cta: { label: 'Upload documents →', href: docsHref },
    });
  }

  /** Ops rejected company compliance review (REJECTED). */
  async sendComplianceRejectedEmail(params: {
    to: string;
    companyName: string;
    companyType: 'CARRIER' | 'SENDER';
    caseType: string;
    decisionNote?: string | null;
  }) {
    const accountType =
      params.companyType === 'CARRIER'
        ? accountTypeLabel('TRANSPORT_COMPANY')
        : accountTypeLabel('SENDER');
    const note = params.decisionNote?.trim();
    const subject = 'CLOX — update on your compliance review';
    const intro = note
      ? `Our compliance team has reviewed your application and was unable to approve it at this time. Reason provided: “${note}”.`
      : 'Our compliance team has reviewed your application and was unable to approve it at this time.';

    const details: EmailDetailRow[] = [
      { label: 'Account type', value: accountType },
      { label: 'Company / Name', value: params.companyName },
      { label: 'Email', value: params.to },
      { label: 'Case type', value: params.caseType },
      { label: 'Status', value: 'REJECTED' },
    ];
    if (note) {
      details.push({ label: 'Decision reason', value: note });
    }

    const text = [
      subject,
      '',
      intro,
      `Account type: ${accountType}`,
      `Company / Name: ${params.companyName}`,
      `Email: ${params.to}`,
      `Case type: ${params.caseType}`,
      'Status: REJECTED',
      note ? `Decision reason: ${note}` : undefined,
      '',
      `If you believe this was in error or need further assistance, please contact support: ${EMAIL_BRAND.supportEmail}`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Compliance Update',
      title: 'Application Not Approved',
      intro,
      details,
      nextSteps: [
        {
          title: 'Review the reason',
          body: note
            ? 'The specific reason from our compliance team is detailed above in the decision note.'
            : 'Your submission did not meet the eligibility requirements for the Australian freight marketplace.',
        },
        {
          title: 'Contact Support',
          body: `If you have questions, updated documentation, or wish to dispute this decision, reach out to ${EMAIL_BRAND.supportEmail}.`,
        },
      ],
      cta: { label: 'Contact Support', href: `mailto:${EMAIL_BRAND.supportEmail}` },
    });
  }

  async sendAccountSuspendedEmail(params: {
    to: string;
    companyName: string;
    companyType: 'CARRIER' | 'SENDER' | 'ADMIN_PARTNER';
    reason: string;
    note?: string | null;
  }) {
    const accountType =
      params.companyType === 'CARRIER'
        ? accountTypeLabel('TRANSPORT_COMPANY')
        : params.companyType === 'ADMIN_PARTNER'
          ? 'Admin partner'
          : accountTypeLabel('SENDER');
    const subject = 'CLOX — your account has been suspended';
    const intro =
      params.companyType === 'ADMIN_PARTNER'
        ? 'Your CLOX admin partner account has been suspended by Super Admin. Ops access is disabled until the account is reactivated.'
        : 'Your CLOX company account has been suspended by an administrator. You cannot sign in or use marketplace features until the account is reactivated.';
    const details: EmailDetailRow[] = [
      { label: 'Account type', value: accountType },
      { label: 'Company / Name', value: params.companyName },
      { label: 'Email', value: params.to },
      { label: 'Reason', value: params.reason },
    ];
    if (params.note?.trim()) {
      details.push({ label: 'Additional note', value: params.note.trim() });
    }

    const text = [
      subject,
      '',
      intro,
      `Account type: ${accountType}`,
      `Company / Name: ${params.companyName}`,
      `Email: ${params.to}`,
      `Reason: ${params.reason}`,
      params.note?.trim() ? `Additional note: ${params.note.trim()}` : undefined,
      '',
      `If you believe this is a mistake, contact ${EMAIL_BRAND.supportEmail}.`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Account suspended',
      title: 'Your CLOX account is suspended',
      intro,
      details,
      nextSteps: [
        {
          title: 'Access paused',
          body: 'Sign-in and marketplace actions are blocked while suspended.',
        },
        {
          title: 'Need help?',
          body: `Contact support at ${EMAIL_BRAND.supportEmail} and reference the reason above.`,
        },
      ],
    });
  }

  async sendAdminInviteEmail(params: {
    to: string;
    role: string;
    name?: string | null;
    regionCode?: string | null;
    territoryCode?: string | null;
    inviteUrl: string;
    refCode?: string | null;
  }) {
    const cloxId = await this.resolveAccountRefByEmail(params.to, params.refCode);
    const typeLabel = accountTypeLabel(params.role);
    const subject = `CLOX admin partner invite — ${typeLabel}`;
    const text = [
      `You are invited to join CLOX as ${typeLabel}.`,
      ...(cloxId ? [`CLOX ID: ${cloxId}`] : []),
      params.name ? `Name: ${params.name}` : undefined,
      `Email: ${params.to}`,
      params.regionCode ? `Region: ${params.regionCode}` : undefined,
      params.territoryCode ? `Territory: ${params.territoryCode}` : undefined,
      '',
      `Accept invite: ${params.inviteUrl}`,
      'After accepting, sign in with OTP, upload KYB documents, and submit for Super Admin review.',
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Admin partner invite',
      title: 'You are invited to CLOX Ops',
      intro: `CLOX Super Admin invited you as ${typeLabel}. Accept the invite, complete KYB, then wait for Super approval before ops access is enabled.`,
      details: [
        ...(cloxId ? [{ label: 'CLOX ID', value: cloxId }] : []),
        { label: 'Account type', value: typeLabel },
        ...(params.name ? [{ label: 'Name', value: params.name }] : []),
        { label: 'Email', value: params.to },
        ...(params.regionCode ? [{ label: 'Region', value: params.regionCode }] : []),
        ...(params.territoryCode
          ? [{ label: 'Territory', value: params.territoryCode }]
          : []),
      ],
      nextSteps: [
        {
          title: 'Accept invite',
          body: 'Open the invite link to confirm your email.',
        },
        {
          title: 'Complete KYB',
          body: 'Upload ABN extract, government ID, and signed Master Administration Agreement, then submit for review.',
        },
      ],
      cta: { label: 'Accept invite →', href: params.inviteUrl },
    });
  }

  async sendCompanyInviteEmail(params: {
    to: string;
    companyType: string;
    legalNameHint?: string | null;
    territoryLabel?: string | null;
    inviteUrl: string;
  }) {
    const typeLabel = params.companyType === 'CARRIER' ? 'transport company' : 'sender';
    const subject = `CLOX invite — register as ${typeLabel}`;
    const text = [
      `You are invited to join CLOX as a ${typeLabel}.`,
      params.legalNameHint ? `Company: ${params.legalNameHint}` : undefined,
      `Email: ${params.to}`,
      params.territoryLabel ? `Territory: ${params.territoryLabel}` : undefined,
      '',
      `Register here: ${params.inviteUrl}`,
      'Use this link so your Local BDE partner can support your onboarding.',
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Marketplace invite',
      title: `Join CLOX as a ${typeLabel}`,
      intro: `A CLOX Local BDE invited you to register. Open the link to create your account and continue onboarding.`,
      details: [
        { label: 'Account type', value: typeLabel },
        ...(params.legalNameHint
          ? [{ label: 'Company', value: params.legalNameHint }]
          : []),
        { label: 'Email', value: params.to },
        ...(params.territoryLabel
          ? [{ label: 'Territory', value: params.territoryLabel }]
          : []),
      ],
      nextSteps: [
        {
          title: 'Register',
          body: 'Open the invite link and complete registration with this email.',
        },
        {
          title: 'Onboard',
          body: 'Finish verification so you can publish jobs or bid on loads.',
        },
      ],
      cta: { label: 'Register →', href: params.inviteUrl },
    });
  }

  async sendAdminProvisionedEmail(params: {
    to: string;
    role: string;
    name?: string | null;
    refCode?: string | null;
  }) {
    const cloxId = await this.resolveAccountRefByEmail(params.to, params.refCode);
    const typeLabel = accountTypeLabel(params.role);
    const login = this.loginCta();
    const subject = 'CLOX admin access approved';
    const text = [
      `Your ${typeLabel} account on CLOX has been approved.`,
      params.name ? `Name: ${params.name}` : undefined,
      `Email: ${params.to}`,
      `Account type: ${typeLabel}`,
      '',
      `Sign in with OTP: ${login.href}`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Admin access',
      title: 'Your CLOX admin account is active',
      intro: `Super Admin approved your ${typeLabel} KYB. You now have scoped ops access.`,
      details: [
        ...(cloxId ? [{ label: 'CLOX ID', value: cloxId }] : []),
        { label: 'Account type', value: typeLabel },
        ...(params.name ? [{ label: 'Name', value: params.name }] : []),
        { label: 'Email', value: params.to },
      ],
      nextSteps: [
        {
          title: 'Sign in',
          body: 'Open the app and request a one-time code for this email.',
        },
        {
          title: 'Use your scope',
          body: 'Access is limited to your assigned state / territory.',
        },
      ],
      cta: login,
    });
  }

  async sendAdminPartnerInfoRequestedEmail(params: {
    to: string;
    role: string;
    name?: string | null;
    companyName: string;
    decisionNote?: string | null;
  }) {
    const typeLabel = accountTypeLabel(params.role);
    const continueHref = this.signInContinueUrl(params.to, '/partner/onboarding');
    const note = params.decisionNote?.trim();
    const subject = 'CLOX — more information needed for your admin partner KYB';
    const text = [
      `Super Admin needs more information for your ${typeLabel} KYB.`,
      `Company: ${params.companyName}`,
      note ? `Ops note: ${note}` : undefined,
      '',
      `Continue onboarding: ${continueHref}`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    return this.sendBranded({
      to: params.to,
      subject,
      text,
      eyebrow: 'Admin partner KYB',
      title: 'Additional information required',
      intro: note
        ? 'Super Admin reviewed your partner KYB and needs additional information before approval. See the note below, update documents, and re-submit.'
        : 'Super Admin reviewed your partner KYB and needs additional information. Sign in, update your documents, and re-submit for review.',
      details: [
        { label: 'Account type', value: typeLabel },
        { label: 'Company', value: params.companyName },
        ...(params.name ? [{ label: 'Name', value: params.name }] : []),
        ...(note ? [{ label: 'Ops note', value: note }] : []),
      ],
      nextSteps: [
        {
          title: 'Sign in',
          body: 'Open partner onboarding with a one-time code for this email.',
        },
        {
          title: 'Update and re-submit',
          body: 'Upload any requested documents, then submit KYB again for Super review.',
        },
      ],
      cta: { label: 'Continue onboarding →', href: continueHref },
    });
  }

  /** Job opened on the market — notify bid-eligible carriers that match the load. */
  async notifyJobPublishedToCarriers(params: {
    carrierEmails: string[];
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string;
    minVehicleClass: string | null;
    originRegionCode: string | null;
    pickupAt: Date | null;
    estimateIncGstCents: number | null;
    requiresDg: boolean;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const jobLabel = params.jobTitle || jobRef;
    const amount =
      params.estimateIncGstCents != null
        ? `A$${(params.estimateIncGstCents / 100).toFixed(2)}`
        : null;
    const details: EmailDetailRow[] = [
      { label: 'Job', value: jobLabel },
      ...(params.originRegionCode
        ? [{ label: 'Origin', value: params.originRegionCode }]
        : []),
      ...(params.minVehicleClass
        ? [{ label: 'Min vehicle', value: params.minVehicleClass }]
        : []),
      ...(params.pickupAt
        ? [{ label: 'Pickup', value: params.pickupAt.toISOString() }]
        : []),
      ...(amount ? [{ label: 'Estimate (inc GST)', value: amount }] : []),
      ...(params.requiresDg ? [{ label: 'DG', value: 'Required' }] : []),
      { label: 'Job ID', value: jobRef },
    ];
    const nextPath = '/market';
    const emails = [...new Set(params.carrierEmails.map((e) => e.trim()).filter(Boolean))];
    const results = await Promise.all(
      emails.map((to) =>
        this.sendBranded({
          to,
          subject: `CLOX — new job on the market: ${jobLabel}`,
          text: [
            `A new job matching your fleet is open for bids: ${jobLabel}.`,
            params.originRegionCode ? `Origin: ${params.originRegionCode}` : undefined,
            params.minVehicleClass ? `Min vehicle: ${params.minVehicleClass}` : undefined,
            amount ? `Estimate (inc GST): ${amount}` : undefined,
            '',
            `Open the market board: ${this.signInContinueUrl(to, nextPath)}`,
          ]
            .filter((line) => line !== undefined)
            .join('\n'),
          eyebrow: 'New market job',
          title: 'A matching job is open for bids',
          intro:
            'A sender published a load that matches your capabilities, region, and vehicle class. Open the market board to review and submit a bid.',
          details,
          nextSteps: [
            {
              title: 'Review on the market board',
              body: 'Confirm route, vehicle class, and estimate before bidding.',
            },
            {
              title: 'Submit a bid',
              body: 'Include vehicle, driver, amount, and ETA. The sender reviews proposals before payment.',
            },
          ],
          cta: {
            label: 'Open market board →',
            href: this.signInContinueUrl(to, nextPath),
          },
        }),
      ),
    );
    return { results, notified: emails.length };
  }

  /** Carrier submitted a bid — notify sender to review proposals on the job. */
  async notifyProposalSubmitted(params: {
    senderEmails: string[];
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string;
    amountIncGstCents: number;
    etaMinutes: number | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const amount = `A$${(params.amountIncGstCents / 100).toFixed(2)}`;
    const jobLabel = params.jobTitle || jobRef;
    const details: EmailDetailRow[] = [
      { label: 'Job', value: jobLabel },
      { label: 'Bid (inc GST)', value: amount },
      ...(params.etaMinutes != null
        ? [{ label: 'ETA', value: `${params.etaMinutes} minutes` }]
        : []),
      { label: 'Job ID', value: jobRef },
    ];
    const nextPath = `/jobs/${params.jobId}`;
    const emails = [...new Set(params.senderEmails.map((e) => e.trim()).filter(Boolean))];
    const results = await Promise.all(
      emails.map((to) =>
        this.sendBranded({
          to,
          subject: `CLOX — new bid on ${jobLabel}`,
          text: [
            `A carrier submitted a bid on your job ${jobLabel}.`,
            `Amount (inc GST): ${amount}`,
            params.etaMinutes != null ? `ETA: ${params.etaMinutes} minutes` : undefined,
            '',
            `Review and accept: ${this.signInContinueUrl(to, nextPath)}`,
          ]
            .filter((line) => line !== undefined)
            .join('\n'),
          eyebrow: 'New bid',
          title: 'A carrier bid on your job',
          intro:
            'A transport company submitted a proposal. Open the job to compare bids and accept one to start payment.',
          details,
          nextSteps: [
            {
              title: 'Review proposals',
              body: 'Open the job detail page to see amount, ETA, and vehicle class for each bid.',
            },
            {
              title: 'Accept & pay',
              body: 'Accepting a bid starts payment. Once paid, the assignment locks for the carrier.',
            },
          ],
          cta: {
            label: 'Review bid →',
            href: this.signInContinueUrl(to, nextPath),
          },
        }),
      ),
    );
    return { results, notified: emails.length };
  }

  /**
   * Sender paid & assignment locked — notify carrier (action) + assigned driver
   * (new trip) + receiver(s) (delivery booked; G0-17 email notify).
   */
  async notifyAssignmentLocked(params: {
    carrierEmails: string[];
    driverEmail: string | null;
    /** Optional third-party pickup-site contacts (per PICKUP stop); pickup-only details. */
    pickupContacts?: Array<{
      email: string;
      name?: string | null;
      pickupSuburb?: string | null;
      pickupAddress?: string | null;
      weightKg?: number | null;
    }>;
    senderEmails?: string[];
    /** Drop receivers (job-level and/or per DROPOFF stop); emailed once each. */
    receivers?: Array<{
      email: string;
      name?: string | null;
      dropSuburb?: string | null;
      dropAddress?: string | null;
    }>;
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string;
    amountIncGstCents: number;
    vehicleLabel: string;
    driverName: string;
    pickupAt?: Date | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const amount = `A$${(params.amountIncGstCents / 100).toFixed(2)}`;
    const jobLabel = params.jobTitle || jobRef;
    const pickupLabel = params.pickupAt
      ? params.pickupAt.toLocaleString('en-AU', {
          timeZone: 'Australia/Sydney',
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : null;
    const details: EmailDetailRow[] = [
      { label: 'Job', value: jobLabel },
      { label: 'Paid (inc GST)', value: amount },
      { label: 'Vehicle', value: params.vehicleLabel },
      { label: 'Driver', value: params.driverName },
      { label: 'Job ID', value: jobRef },
    ];
    if (pickupLabel) {
      details.splice(1, 0, { label: 'Scheduled pickup', value: pickupLabel });
    }

    const carrierEmails = [
      ...new Set(params.carrierEmails.map((e) => e.trim()).filter(Boolean)),
    ];
    const carrierResults = await Promise.all(
      carrierEmails.map((to) =>
        this.sendBranded({
          to,
          subject: `CLOX — bid accepted · ${jobLabel}`,
          text: [
            `Your bid was accepted and paid for job ${jobLabel}.`,
            `Amount (inc GST): ${amount}`,
            `Vehicle: ${params.vehicleLabel}`,
            `Driver: ${params.driverName}`,
            '',
            `Open assignments: ${this.signInContinueUrl(to, '/assignments')}`,
          ].join('\n'),
          eyebrow: 'Bid won',
          title: 'Your bid was accepted',
          intro:
            'The sender paid for this job. The assignment is locked. Confirm crew readiness and make sure the driver can start the trip.',
          details,
          nextSteps: [
            {
              title: 'Open assignments',
              body: 'Review the locked assignment and reassign vehicle/driver only if needed before the trip starts.',
            },
            {
              title: 'Driver trip',
              body: 'The assigned driver can open My trips to complete safety checks and start.',
            },
          ],
          cta: {
            label: 'Open assignments →',
            href: this.signInContinueUrl(to, '/assignments'),
          },
        }),
      ),
    );

    let driverResult: { skipped: boolean } | null = null;
    const driverTo = params.driverEmail?.trim();
    if (driverTo) {
      driverResult = await this.sendBranded({
        to: driverTo,
        subject: `CLOX — new trip · ${jobLabel}`,
        text: [
          `You have been assigned a new trip: ${jobLabel}.`,
          `Vehicle: ${params.vehicleLabel}`,
          '',
          `Open My trips: ${this.signInContinueUrl(driverTo, '/trips')}`,
        ].join('\n'),
        eyebrow: 'New trip',
        title: 'You have a new trip',
        intro:
          'Your carrier won this job and payment is confirmed. Open My trips to complete safety checks and start when ready.',
        details: details.filter((d) => d.label !== 'Paid (inc GST)'),
        nextSteps: [
          {
            title: 'Open My trips',
            body: 'Complete pre-trip safety and mass declarations before starting.',
          },
        ],
        cta: {
          label: 'Open My trips →',
          href: this.signInContinueUrl(driverTo, '/trips'),
        },
      });
    }

    const receiversByEmail = new Map<
      string,
      {
        email: string;
        name?: string | null;
        dropSuburb?: string | null;
        dropAddress?: string | null;
      }
    >();
    for (const r of params.receivers ?? []) {
      const email = r.email?.trim().toLowerCase();
      if (!email?.includes('@') || receiversByEmail.has(email)) continue;
      receiversByEmail.set(email, { ...r, email });
    }

    const receiverResults = await Promise.all(
      [...receiversByEmail.values()].map((receiver) => {
        const greetingName = receiver.name?.trim() || 'there';
        const receiverDetails: EmailDetailRow[] = [
          { label: 'Job', value: jobLabel },
          ...(pickupLabel
            ? [{ label: 'Scheduled pickup', value: pickupLabel }]
            : []),
          ...(receiver.dropSuburb
            ? [{ label: 'Drop suburb', value: receiver.dropSuburb }]
            : []),
          ...(receiver.dropAddress
            ? [{ label: 'Drop address', value: receiver.dropAddress }]
            : []),
          { label: 'Job ID', value: jobRef },
        ];
        return this.sendBranded({
          to: receiver.email,
          subject: `CLOX — delivery booked · ${jobLabel}`,
          text: [
            `Hi ${greetingName},`,
            '',
            `A delivery has been booked for you on CLOX (${jobLabel}).`,
            receiver.dropAddress
              ? `Drop address: ${receiver.dropAddress}`
              : receiver.dropSuburb
                ? `Drop suburb: ${receiver.dropSuburb}`
                : null,
            pickupLabel ? `Scheduled pickup: ${pickupLabel}` : null,
            '',
            'You do not need an account. We will email you again when the driver is approaching and when they arrive so you can sign proof of delivery on the driver’s device.',
          ]
            .filter(Boolean)
            .join('\n'),
          eyebrow: 'Delivery booked',
          title: 'A delivery is coming to you',
          intro: `Hi ${greetingName} — the sender and carrier have confirmed this job. You will get further emails when the driver is near and when they arrive. Proof of delivery is signed on the driver’s device (no login needed).`,
          details: receiverDetails,
          nextSteps: [
            {
              title: 'Be ready to receive',
              body: 'Have someone available at the drop address when the driver arrives.',
            },
            {
              title: 'Sign on the driver’s device',
              body: 'You will sign proof of delivery on the driver’s screen (Sign-on-Glass). No CLOX account is required.',
            },
          ],
        });
      }),
    );

    return {
      carrier: carrierResults,
      driver: driverResult,
      receiver: receiverResults,
      notifiedCarrier: carrierEmails.length,
      notifiedDriver: Boolean(driverTo),
      notifiedReceiver: receiversByEmail.size,
      ...(await this.sendPickupBookedEmails({
        pickupContacts: params.pickupContacts,
        excludeEmails: [
          params.driverEmail,
          ...params.carrierEmails,
          ...(params.senderEmails ?? []),
        ],
        jobLabel,
        jobRef,
        pickupLabel,
        vehicleLabel: params.vehicleLabel,
        driverName: params.driverName,
      })),
    };
  }

  private async sendPickupBookedEmails(params: {
    pickupContacts?: Array<{
      email: string;
      name?: string | null;
      pickupSuburb?: string | null;
      pickupAddress?: string | null;
      weightKg?: number | null;
    }>;
    excludeEmails: Array<string | null | undefined>;
    jobLabel: string;
    jobRef: string;
    pickupLabel: string | null;
    vehicleLabel: string;
    driverName: string;
  }) {
    const exclude = new Set<string>(
      params.excludeEmails
        .filter((e): e is string => Boolean(e?.includes('@')))
        .map((e) => e.trim().toLowerCase()),
    );
    const byEmail = new Map<
      string,
      {
        email: string;
        name?: string | null;
        pickupSuburb?: string | null;
        pickupAddress?: string | null;
        weightKg?: number | null;
      }
    >();
    for (const p of params.pickupContacts ?? []) {
      const key = p.email?.trim().toLowerCase();
      if (!key?.includes('@') || exclude.has(key) || byEmail.has(key)) continue;
      byEmail.set(key, { ...p, email: p.email.trim() });
    }
    const pickupContacts = await Promise.all(
      [...byEmail.values()].map((pickup) => {
        const greetingName = pickup.name?.trim() || 'there';
        const pickupDetails: EmailDetailRow[] = [
          { label: 'Job', value: params.jobLabel },
          ...(params.pickupLabel
            ? [{ label: 'Scheduled pickup', value: params.pickupLabel }]
            : []),
          ...(pickup.pickupSuburb
            ? [{ label: 'Pickup suburb', value: pickup.pickupSuburb }]
            : []),
          ...(pickup.pickupAddress
            ? [{ label: 'Pickup address', value: pickup.pickupAddress }]
            : []),
          ...(typeof pickup.weightKg === 'number' && pickup.weightKg > 0
            ? [{ label: 'Load weight', value: `${pickup.weightKg} kg` }]
            : []),
          { label: 'Vehicle', value: params.vehicleLabel },
          { label: 'Driver', value: params.driverName },
          { label: 'Job ID', value: params.jobRef },
        ];
        return this.sendBranded({
          to: pickup.email,
          subject: `CLOX — pickup booked · ${params.jobLabel}`,
          text: [
            `Hi ${greetingName},`,
            '',
            `A freight pickup has been booked at your site on CLOX (${params.jobLabel}).`,
            pickup.pickupAddress
              ? `Pickup address: ${pickup.pickupAddress}`
              : pickup.pickupSuburb
                ? `Pickup suburb: ${pickup.pickupSuburb}`
                : null,
            params.pickupLabel ? `Scheduled pickup: ${params.pickupLabel}` : null,
            `Vehicle: ${params.vehicleLabel} · Driver: ${params.driverName}`,
            '',
            'You do not need a CLOX account. We will email you when the driver is approaching and when they arrive at the gate to load.',
          ]
            .filter(Boolean)
            .join('\n'),
          eyebrow: 'Pickup booked',
          title: 'A truck is scheduled to collect freight',
          intro: `Hi ${greetingName} — a carrier has been confirmed to collect freight from your site. We will email you again when the driver is approaching and when they arrive to load (no CLOX login needed).`,
          details: pickupDetails,
          nextSteps: [
            {
              title: 'Prepare load for dispatch',
              body: 'Have the freight staged and ready for loading ahead of the scheduled pickup window.',
            },
          ],
        });
      }),
    );
    return {
      pickupContacts,
      notifiedPickupContacts: byEmail.size,
    };
  }

  private async sendPickupExceptionEmails(params: {
    pickupContactEmails?: string[];
    excludeEmails: Array<string | null | undefined>;
    jobTitle: string;
    jobRef: string;
    kind: string;
  }) {
    const targets = filterReceiverOnlyEmails(
      params.pickupContactEmails ?? [],
      params.excludeEmails,
    );
    if (targets.length === 0) return [];
    const kindLabel = receiverExceptionKindLabel(params.kind);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || params.jobRef },
      { label: 'Job ID', value: params.jobRef },
      { label: 'Status', value: kindLabel },
    ];
    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBrandedSafe({
          to,
          subject: 'CLOX — pickup update: possible delay',
          text: `Your scheduled freight pickup (${params.jobTitle || params.jobRef}) may be delayed due to a ${kindLabel.toLowerCase()}. We will email you with an updated ETA or replacement vehicle details shortly. No CLOX login is required.`,
          eyebrow: 'Pickup update',
          title: 'Your scheduled pickup may be delayed',
          intro:
            'There has been a disruption affecting the assigned truck for your pickup. The carrier is arranging a response and we will email you with an updated ETA or replacement crew details shortly. No CLOX login is required.',
          details,
        }),
      );
    }
    return results;
  }

  /** Trip exception opened — notify carrier (action) + sender (delay) + driver confirm (+ receiver on MID_TRIP). */
  async notifyTripExceptionOpened(params: {
    driverEmail: string;
    carrierEmails: string[];
    senderEmail: string | null;
    receiverEmails?: string[];
    pickupContactEmails?: string[];
    opsEmail?: string | null;
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    kind: string;
    phase: string;
    reasonCode?: string | null;
    note: string;
    exceptionId: string;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Kind', value: params.kind },
      { label: 'Phase', value: params.phase },
      ...(params.reasonCode
        ? [{ label: 'Reason', value: params.reasonCode }]
        : []),
      { label: 'Note', value: params.note },
      { label: 'Exception ID', value: params.exceptionId },
    ];

    const driverResult = await this.sendBrandedSafe({
      to: params.driverEmail,
      subject: 'CLOX — issue report received',
      text: `We received your trip issue report (${params.kind}). Your carrier has been notified.`,
      eyebrow: 'Trip exception',
      title: 'Issue report received',
      intro:
        'Your report was logged. Your transport company has been notified and must act. You will get another message when a replacement is assigned or the issue is resolved.',
      details,
    });

    const carrierCta = {
      label: 'Open exceptions →',
      href: `${this.adminAppUrl()}/carrier/exceptions/${params.exceptionId}`,
    };
    const carrierResults = await Promise.all(
      [...new Set(params.carrierEmails.filter(Boolean))].map((to) =>
        this.sendBranded({
          to,
          subject: 'CLOX — action required: trip exception',
          text: `Action required: ${params.kind} on job ${params.jobTitle || jobRef}. Open the exceptions inbox.`,
          eyebrow: 'Action required',
          title: 'Trip exception — act now',
          intro:
            'A driver reported an issue on an active assignment. Open the exceptions inbox to reassign, continue, or escalate. This is not a silent event.',
          details,
          nextSteps: [
            {
              title: 'Review the exception',
              body: 'Confirm GPS/note and whether this is pre-trip or mid-trip.',
            },
            {
              title: 'Reassign or continue',
              body: 'Use intra-fleet reassign when possible. Escalate explicitly if you cannot rescue.',
            },
          ],
          cta: carrierCta,
        }),
      ),
    );

    let senderResult: { skipped: boolean } | null = null;
    if (params.senderEmail) {
      senderResult = await this.sendBrandedSafe({
        to: params.senderEmail,
        subject: 'CLOX — update on your shipment',
        text: `There is an issue on job ${params.jobTitle || jobRef} (${params.kind}). Your carrier is handling it.`,
        eyebrow: 'Shipment update',
        title: 'Issue on your shipment',
        intro:
          'The assigned driver reported an issue. Your carrier has been notified and is arranging a response. You will be updated when a replacement is confirmed or the plan changes.',
        details: details.filter((d) => d.label !== 'Exception ID'),
      });
    }

    let opsResult: { skipped: boolean } | null = null;
    const opsTo = params.opsEmail ?? this.config.get('NOTIFY_EMAIL', { infer: true });
    if (opsTo && !params.carrierEmails.includes(opsTo)) {
      opsResult = await this.sendBrandedSafe({
        to: opsTo,
        subject: `CLOX Ops — trip exception ${params.kind}`,
        text: `Trip exception ${params.exceptionId} opened (${params.phase}).`,
        eyebrow: 'Ops digest',
        title: 'Trip exception opened',
        intro: 'A trip exception was opened. Carrier action is required.',
        details,
      });
    }

    const receiverResults = [];
    if (params.phase === 'MID_TRIP') {
      const receiverOnlyTargets = filterReceiverOnlyEmails(
        params.receiverEmails ?? [],
        [params.driverEmail, ...params.carrierEmails, params.senderEmail, opsTo],
      );
      const kindLabel = receiverExceptionKindLabel(params.kind);
      const receiverDetails: EmailDetailRow[] = [
        { label: 'Job', value: params.jobTitle || jobRef },
        { label: 'Job ID', value: jobRef },
        { label: 'Status', value: kindLabel },
      ];
      for (const to of receiverOnlyTargets) {
        receiverResults.push(
          await this.sendBranded({
            to,
            subject: 'CLOX — delivery update: possible delay',
            text: `Your incoming delivery (${params.jobTitle || jobRef}) may be delayed due to a ${kindLabel.toLowerCase()}. We will email you with an updated ETA or replacement vehicle details shortly. No CLOX login is required.`,
            eyebrow: 'Delivery update',
            title: 'Your delivery may be delayed',
            intro:
              'There has been a transit disruption on your incoming delivery. The carrier is arranging a response and we will email you with an updated ETA or replacement vehicle details shortly. No CLOX login is required.',
            details: receiverDetails,
          }),
        );
      }
    }

    return {
      driver: driverResult,
      carrier: carrierResults,
      sender: senderResult,
      ops: opsResult,
      pickupContacts: await this.sendPickupExceptionEmails({
        pickupContactEmails: params.pickupContactEmails,
        excludeEmails: [params.driverEmail, ...params.carrierEmails, params.senderEmail, opsTo],
        jobTitle: params.jobTitle,
        jobRef,
        kind: params.kind,
      }),
      receiver: receiverResults,
    };
  }

  async notifyTripExceptionContinued(params: {
    driverEmail: string | null;
    carrierEmails: string[];
    senderEmail: string | null;
    receiverEmails?: string[];
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    note: string;
    etaNote: string | null;
    exceptionId: string;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Note', value: params.note },
      ...(params.etaNote ? [{ label: 'ETA update', value: params.etaNote }] : []),
      { label: 'Exception ID', value: params.exceptionId },
    ];
    const targets = new Set(
      [params.driverEmail, ...params.carrierEmails, params.senderEmail].filter(
        (e): e is string => Boolean(e),
      ),
    );
    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — trip continuing after issue',
          text: `Job ${params.jobTitle || jobRef} will continue. ${params.note}`,
          eyebrow: 'Trip update',
          title: 'Repair & continue',
          intro:
            'The carrier chose to continue this trip after the reported issue. Check the latest ETA and status in the app.',
          details,
        }),
      );
    }

    const receiverOnlyTargets = filterReceiverOnlyEmails(
      params.receiverEmails ?? [],
      [...targets],
    );
    const receiverDetails: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      ...(params.etaNote ? [{ label: 'Updated ETA', value: params.etaNote }] : []),
    ];
    for (const to of receiverOnlyTargets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — delivery update: back on track',
          text: [
            `Your incoming delivery (${params.jobTitle || jobRef}) is continuing after a brief delay.`,
            params.etaNote ? `Updated ETA: ${params.etaNote}` : null,
            'No CLOX login is required.',
          ]
            .filter(Boolean)
            .join(' '),
          eyebrow: 'Delivery update',
          title: 'Your delivery is continuing',
          intro:
            'Good news — the transit issue has been resolved and your incoming delivery is continuing. No CLOX login is required.',
          details: receiverDetails,
        }),
      );
    }
    return results;
  }

  async notifyTripExceptionEscalated(params: {
    driverEmail: string | null;
    carrierEmails: string[];
    senderEmail: string | null;
    pickupContactEmails?: string[];
    opsEmail?: string | null;
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    kind: string;
    phase: string;
    note: string;
    automatic: boolean;
    exceptionId: string;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Kind', value: params.kind },
      { label: 'Phase', value: params.phase },
      { label: 'Escalation', value: params.automatic ? 'Automatic (SLA)' : 'Carrier requested' },
      { label: 'Note', value: params.note },
      { label: 'Exception ID', value: params.exceptionId },
    ];

    const opsTo = params.opsEmail ?? this.config.get('NOTIFY_EMAIL', { infer: true });
    if (opsTo) {
      await this.sendBranded({
        to: opsTo,
        subject: 'CLOX Ops — trip exception escalated (action)',
        text: `Escalated exception ${params.exceptionId} on job ${params.jobTitle || jobRef}.`,
        eyebrow: 'Ops action required',
        title: 'Exception escalated',
        intro: params.automatic
          ? 'A pre-trip exception was not handled within the SLA and was auto-escalated. Review the Ops exceptions queue.'
          : 'A carrier escalated a trip exception to Ops. Review the Ops exceptions queue.',
        details,
        cta: {
          label: 'Open Ops exceptions →',
          href: `${this.adminAppUrl()}/ops/exceptions`,
        },
      });
    }

    const others = new Set(
      [params.driverEmail, ...params.carrierEmails, params.senderEmail].filter(
        (e): e is string => Boolean(e) && e !== opsTo,
      ),
    );
    for (const to of others) {
      await this.sendBranded({
        to,
        subject: 'CLOX — trip exception escalated',
        text: `Exception on job ${params.jobTitle || jobRef} was escalated to Ops.`,
        eyebrow: 'Shipment update',
        title: 'Exception escalated',
        intro:
          'This trip exception was escalated to CLOX Ops. You will receive another update when it is resolved.',
        details: details.filter((d) => d.label !== 'Exception ID'),
      });
    }
    return { opsNotified: Boolean(opsTo) };
  }

  async notifyTripExceptionReleased(params: {
    driverEmail: string | null;
    carrierEmails: string[];
    senderEmail: string | null;
    receiverEmails?: string[];
    pickupContactEmails?: string[];
    opsEmail?: string | null;
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    note: string;
    exceptionId: string;
    phase: string;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Phase', value: params.phase },
      { label: 'Note', value: params.note },
      { label: 'Exception ID', value: params.exceptionId },
    ];
    const opsTo = params.opsEmail ?? this.config.get('NOTIFY_EMAIL', { infer: true });
    const targets = new Set(
      [params.driverEmail, ...params.carrierEmails, params.senderEmail, opsTo].filter(
        (e): e is string => Boolean(e),
      ),
    );
    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — trip released / cancelled (explicit)',
          text: `Job ${params.jobTitle || jobRef} was explicitly released from the exception path (not a silent marketplace swap).`,
          eyebrow: 'Explicit release',
          title: 'Trip released from exception',
          intro:
            'The carrier explicitly released this trip (cancel / marketplace path). This is never silent. Stripe/marketplace re-list hooks are queued for M10.',
          details,
        }),
      );
    }

    const receiverOnlyTargets = filterReceiverOnlyEmails(
      params.receiverEmails ?? [],
      [...targets],
    );
    const receiverDetails: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
    ];
    for (const to of receiverOnlyTargets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — delivery update: being rescheduled',
          text: `Your incoming delivery (${params.jobTitle || jobRef}) is being reassigned to a replacement carrier. We will notify you once a new vehicle and driver are confirmed. Please contact the sender if you need to adjust your receiving window. No CLOX login is required.`,
          eyebrow: 'Delivery update',
          title: 'Delivery delayed — arranging a replacement',
          intro:
            'The assigned carrier is no longer able to complete this delivery, and a replacement carrier is being arranged. We will email you once a new vehicle and driver are confirmed. Please contact the sender if you need to adjust your receiving window. No CLOX login is required.',
          details: receiverDetails,
        }),
      );
    }
    return results;
  }

  async notifyTripExceptionReplacementProposed(params: {
    carrierEmails: string[];
    senderEmail: string | null;
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    vehicleLabel: string;
    driverName: string;
    exceptionId: string;
    note: string | null;
    /** Recipient email → locale (UGC note stays verbatim). */
    localeByEmail?: Record<string, string | null | undefined>;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Proposed vehicle', value: params.vehicleLabel },
      { label: 'Proposed driver', value: params.driverName },
      { label: 'Exception ID', value: params.exceptionId },
    ];
    if (params.note) details.push({ label: 'Note', value: params.note });
    const targets = new Set(
      [...params.carrierEmails, params.senderEmail].filter(
        (e): e is string => Boolean(e),
      ),
    );
    const results = [];
    for (const to of targets) {
      const isSender = to === params.senderEmail;
      const locale = params.localeByEmail?.[to.toLowerCase()] ?? null;
      const subject = tNotify(
        locale,
        isSender
          ? 'exception.replacementProposed.email.sender.subject'
          : 'exception.replacementProposed.email.carrier.subject',
      );
      const title = tNotify(
        locale,
        isSender
          ? 'exception.replacementProposed.email.sender.title'
          : 'exception.replacementProposed.email.carrier.title',
      );
      const intro = tNotify(
        locale,
        isSender
          ? 'exception.replacementProposed.email.sender.intro'
          : 'exception.replacementProposed.email.carrier.intro',
      );
      results.push(
        await this.sendBranded({
          to,
          subject,
          text: `Job ${params.jobTitle || jobRef}: proposed ${params.driverName} / ${params.vehicleLabel}. Sender must approve.`,
          eyebrow: 'Exception',
          title,
          intro,
          details,
          cta: {
            label: 'Open CLOX →',
            href: this.adminAppUrl(),
          },
        }),
      );
    }
    return results;
  }

  async notifyTripExceptionReplacementRejected(params: {
    carrierEmails: string[];
    senderEmail: string | null;
    driverEmail: string | null;
    receiverEmails?: string[];
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    note: string;
    exceptionId: string;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Reason', value: params.note },
      { label: 'Exception ID', value: params.exceptionId },
    ];
    const targets = new Set(
      [
        params.senderEmail,
        params.driverEmail,
        ...params.carrierEmails,
      ].filter((e): e is string => Boolean(e)),
    );
    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — replacement rejected · job cancelled',
          text: `Job ${params.jobTitle || jobRef} cancelled: sender rejected the proposed replacement.`,
          eyebrow: 'Exception',
          title: 'Replacement rejected',
          intro:
            'The sender rejected the proposed replacement. The job has been cancelled and a refund will be processed per payment policy.',
          details,
          cta: {
            label: 'Open CLOX →',
            href: this.adminAppUrl(),
          },
        }),
      );
    }

    const receiverOnlyTargets = filterReceiverOnlyEmails(
      params.receiverEmails ?? [],
      [...targets],
    );
    const receiverDetails: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
    ];
    for (const to of receiverOnlyTargets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — delivery update: delivery cancelled',
          text: `Your scheduled delivery (${params.jobTitle || jobRef}) has been cancelled. Please contact the sender for rescheduled delivery arrangements. No CLOX login is required.`,
          eyebrow: 'Delivery update',
          title: 'Scheduled delivery cancelled',
          intro:
            'This scheduled delivery has been cancelled. Please contact the sender for rescheduled delivery arrangements. No CLOX login is required.',
          details: receiverDetails,
        }),
      );
    }
    return results;
  }

  async notifyTripExceptionReassigned(params: {
    driverEmail: string | null;
    previousDriverEmail: string | null;
    pickupContactEmails?: string[];
    carrierEmails: string[];
    senderEmail: string | null;
    receiverEmails?: string[];
    jobTitle: string;
    jobId: string;

    jobRefCode?: string | null;
    vehicleLabel: string;
    driverName: string;
    exceptionId: string;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'New vehicle', value: params.vehicleLabel },
      { label: 'New driver', value: params.driverName },
      { label: 'Exception ID', value: params.exceptionId },
    ];
    const seen = new Set<string>();
    const pushUnique = (list: string[], email: string | null | undefined) => {
      const trimmed = email?.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      list.push(trimmed);
    };

    const platformTargets: string[] = [];
    for (const email of [
      params.driverEmail,
      params.previousDriverEmail,
      ...params.carrierEmails,
      params.senderEmail,
    ]) {
      pushUnique(platformTargets, email);
    }

    const pickupOnlyTargets: string[] = [];
    for (const email of params.pickupContactEmails ?? []) {
      pushUnique(pickupOnlyTargets, email);
    }
    if (pickupOnlyTargets.length > 0) {
      const pickupReassignDetails: EmailDetailRow[] = [
        { label: 'Job', value: params.jobTitle || jobRef },
        { label: 'Job ID', value: jobRef },
        { label: 'New vehicle', value: params.vehicleLabel },
        { label: 'New driver', value: params.driverName },
      ];
      for (const to of pickupOnlyTargets) {
        await this.sendBranded({
          to,
          subject: 'CLOX — pickup update: crew reassigned',
          text: `Your scheduled pickup (${params.jobTitle || jobRef}) has been reassigned to ${params.driverName} (${params.vehicleLabel}). No account is needed — we will notify you again when the driver is approaching.`,
          eyebrow: 'Pickup update',
          title: 'Pickup reassigned to a new crew',
          intro:
            'Your scheduled freight pickup has been reassigned to a replacement vehicle and driver so loading can proceed smoothly. No CLOX login is required.',
          details: pickupReassignDetails,
        });
      }
    }

    const receiverOnlyTargets: string[] = [];
    for (const email of params.receiverEmails ?? []) {
      pushUnique(receiverOnlyTargets, email);
    }

    const results = [];
    for (const to of platformTargets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — job reassigned to a replacement crew',
          text: `Job ${params.jobTitle || jobRef} has been reassigned to ${params.driverName} (${params.vehicleLabel}).`,
          eyebrow: 'Trip update',
          title: 'Job reassigned',
          intro:
            'This job has been reassigned to a replacement vehicle and driver. Check CLOX for the latest trip status and ETA.',
          details,
          cta: {
            label: 'Open CLOX →',
            href: this.adminAppUrl(),
          },
        }),
      );
    }

    const receiverDetails: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'New vehicle', value: params.vehicleLabel },
      { label: 'New driver', value: params.driverName },
    ];
    for (const to of receiverOnlyTargets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — delivery update: job reassigned',
          text: `Your incoming delivery (${params.jobTitle || jobRef}) has been reassigned to ${params.driverName} (${params.vehicleLabel}). No account is needed — we will notify you again when the driver is approaching.`,
          eyebrow: 'Delivery update',
          title: 'Delivery reassigned to a new crew',
          intro:
            'Your incoming delivery has been reassigned to a replacement vehicle and driver so it can continue without disruption. No CLOX login is required.',
          details: receiverDetails,
        }),
      );
    }
    return results;
  }

  /** Approaching alert for an optional third-party pickup site / warehouse contact */
  async notifyTripApproachingPickup(params: {
    pickupContactEmails: string[];
    jobId: string;
    jobRefCode?: string | null;
    jobTitle: string | null;
    pickupSuburb: string | null;
    pickupAddress: string | null;
    etaLabel: string | null;
    source: 'DRIVER' | 'ETA_AUTO';
    driverName?: string | null;
    vehicleRego?: string | null;
    facePhoto?: {
      filename: string;
      content: Buffer;
      contentType?: string;
    } | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Driver', value: params.driverName || '—' },
      { label: 'Vehicle', value: params.vehicleRego || '—' },
      { label: 'Pickup suburb', value: params.pickupSuburb || '—' },
      { label: 'Pickup address', value: params.pickupAddress || '—' },
    ];
    if (params.etaLabel) details.push({ label: 'ETA', value: params.etaLabel });
    details.push({
      label: 'Source',
      value: params.source === 'DRIVER' ? 'Driver notified early' : 'System ETA alert',
    });
    if (params.facePhoto) {
      details.push({
        label: 'Driver photo',
        value: `Attached: ${params.facePhoto.filename}`,
      });
    }

    const targets = new Set<string>();
    for (const e of params.pickupContactEmails) {
      if (e?.includes('@')) targets.add(e.trim().toLowerCase());
    }

    const driverLabel = params.driverName || 'The driver';
    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — driver approaching pickup',
          text: [
            `${driverLabel} is approaching for pickup on job ${params.jobTitle || jobRef} (${params.pickupSuburb || 'pickup'}).`,
            params.vehicleRego ? `Vehicle: ${params.vehicleRego}` : null,
            params.etaLabel ? `ETA: ${params.etaLabel}` : null,
            params.facePhoto ? `Driver photo attached: ${params.facePhoto.filename}` : null,
          ]
            .filter(Boolean)
            .join('\n'),
          eyebrow: 'Pickup update',
          title: 'Driver approaching pickup',
          intro:
            `${driverLabel} is on the way to your pickup site` +
            (params.vehicleRego ? ` in ${params.vehicleRego}` : '') +
            '. Please have the load ready for loading. A driver photo is attached when available. No CLOX login is required.',
          details,
          attachments: params.facePhoto ? [params.facePhoto] : undefined,
        }),
      );
    }
    return { sentTo: [...targets], results };
  }

  /** Informational arrival email for optional third-party pickup site contact */
  async notifyTripAtPickup(params: {
    pickupContactEmails: string[];
    jobId: string;
    jobRefCode?: string | null;
    jobTitle: string | null;
    pickupSuburb: string | null;
    pickupAddress: string | null;
    driverName?: string | null;
    vehicleRego?: string | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      ...(params.driverName ? [{ label: 'Driver', value: params.driverName }] : []),
      ...(params.vehicleRego ? [{ label: 'Vehicle', value: params.vehicleRego }] : []),
      { label: 'Pickup suburb', value: params.pickupSuburb || '—' },
      { label: 'Pickup address', value: params.pickupAddress || '—' },
    ];

    const targets = new Set<string>();
    for (const e of params.pickupContactEmails) {
      if (e?.includes('@')) targets.add(e.trim().toLowerCase());
    }

    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — driver arrived at pickup site',
          text: `Driver has arrived at the pickup site for job ${params.jobTitle || jobRef} (${params.pickupSuburb || 'pickup'}).`,
          eyebrow: 'Pickup update',
          title: 'Driver arrived at pickup site',
          intro:
            'The driver has arrived at your pickup location to collect the load. No CLOX login is required.',
          details,
        }),
      );
    }
    return { sentTo: [...targets], results };
  }

  /** M10 — driver early notify / auto approaching */
  async notifyTripApproaching(params: {
    senderEmails: string[];
    receiverEmail: string | null;
    receiverEmails?: string[];
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string | null;
    dropSuburb: string | null;
    dropAddress: string | null;
    etaLabel: string | null;
    source: 'DRIVER' | 'ETA_AUTO';
    driverName?: string | null;
    vehicleRego?: string | null;
    facePhoto?: {
      filename: string;
      content: Buffer;
      contentType?: string;
    } | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Driver', value: params.driverName || '—' },
      { label: 'Vehicle', value: params.vehicleRego || '—' },
      { label: 'Drop suburb', value: params.dropSuburb || '—' },
      { label: 'Drop address', value: params.dropAddress || '—' },
    ];
    if (params.etaLabel) details.push({ label: 'ETA', value: params.etaLabel });
    details.push({
      label: 'Source',
      value: params.source === 'DRIVER' ? 'Driver notified early' : 'System ETA alert',
    });
    if (params.facePhoto) {
      details.push({
        label: 'Driver photo',
        value: `Attached: ${params.facePhoto.filename}`,
      });
    }

    const targets = new Set<string>();
    for (const e of [
      ...params.senderEmails,
      params.receiverEmail,
      ...(params.receiverEmails ?? []),
    ]) {
      if (e?.includes('@')) targets.add(e.trim().toLowerCase());
    }

    const driverLabel = params.driverName || 'The driver';
    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — driver approaching delivery',
          text: [
            `${driverLabel} is approaching for job ${params.jobTitle || jobRef} (${params.dropSuburb || 'drop'}).`,
            params.vehicleRego ? `Vehicle: ${params.vehicleRego}` : null,
            params.facePhoto ? `Driver photo attached: ${params.facePhoto.filename}` : null,
          ]
            .filter(Boolean)
            .join('\n'),
          eyebrow: 'Delivery update',
          title: 'Driver approaching',
          intro:
            `${driverLabel} is on the way to the delivery site` +
            (params.vehicleRego ? ` in ${params.vehicleRego}` : '') +
            '. Please prepare to receive the load. A driver photo is attached when available. No action is required in the app for receivers.',
          details,
          attachments: params.facePhoto ? [params.facePhoto] : undefined,
        }),
      );
    }
    return { sentTo: [...targets], results };
  }

  /** M10 — first AT_DROPOFF (informational; no sign link) */
  async notifyTripAtDropoff(params: {
    senderEmails: string[];
    carrierEmails: string[];
    receiverEmail: string | null;
    receiverEmails?: string[];
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string | null;
    dropSuburb: string | null;
    dropAddress: string | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Drop suburb', value: params.dropSuburb || '—' },
      { label: 'Drop address', value: params.dropAddress || '—' },
    ];

    const targets = new Set<string>();
    for (const e of [
      ...params.senderEmails,
      ...params.carrierEmails,
      params.receiverEmail,
      ...(params.receiverEmails ?? []),
    ]) {
      if (e?.includes('@')) targets.add(e.trim().toLowerCase());
    }

    const results = [];
    for (const to of targets) {
      results.push(
        await this.sendBranded({
          to,
          subject: 'CLOX — driver at delivery site',
          text: `Driver has arrived at the delivery site for job ${params.jobTitle || jobRef}.`,
          eyebrow: 'Delivery update',
          title: 'Driver at delivery site',
          intro:
            'The driver has arrived at the drop-off location. The receiver will sign proof of delivery on the driver’s device (SOG).',
          details,
        }),
      );
    }
    return { sentTo: [...targets], results };
  }

  /** M10 — POD finalized; POD PDF attached for sender / receiver / carrier */
  async notifyPodFinalized(params: {
    senderEmails: string[];
    receiverEmail: string | null;
    receiverEmails?: string[];
    carrierEmails?: string[];
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string | null;
    dropSuburb: string | null;
    signerName: string;
    attachments?: Array<{
      filename: string;
      content: Buffer;
      contentType?: string;
    }>;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Drop suburb', value: params.dropSuburb || '—' },
      { label: 'Signed by', value: params.signerName },
      {
        label: 'Attachments',
        value: params.attachments?.length
          ? params.attachments.map((a) => a.filename).join(', ')
          : 'None',
      },
    ];
    const platformTargets = new Set<string>();
    for (const e of [...params.senderEmails, ...(params.carrierEmails ?? [])]) {
      if (e?.includes('@')) platformTargets.add(e.trim().toLowerCase());
    }
    const receiverOnlyTargets = new Set<string>(
      filterReceiverOnlyEmails(
        [params.receiverEmail, ...(params.receiverEmails ?? [])],
        [...platformTargets],
      ).map((e) => e.toLowerCase()),
    );
    const targets = new Set<string>([...platformTargets, ...receiverOnlyTargets]);
    if (targets.size === 0) {
      this.logger.warn(
        `POD finalized email skipped — no sender/carrier/receiver addresses for job ${params.jobId}`,
      );
      return { sentTo: [] as string[], results: [] as Array<{ skipped: boolean }> };
    }

    const results: Array<{ skipped: boolean; to: string; error?: string }> = [];
    for (const to of targets) {
      const isReceiverOnly = receiverOnlyTargets.has(to);
      try {
        const result = await this.sendBranded({
          to,
          subject: 'CLOX — delivery completed (POD attached)',
          text: [
            `POD finalized for job ${params.jobTitle || jobRef}, signed by ${params.signerName}.`,
            params.attachments?.length
              ? `Attached: ${params.attachments.map((a) => a.filename).join(', ')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
          eyebrow: 'Proof of delivery',
          title: 'Delivery completed',
          intro: isReceiverOnly
            ? 'Proof of delivery has been captured on the driver’s device (signature + photos). Your POD PDF is attached to this email. No CLOX login is required.'
            : 'Proof of delivery has been captured on the driver’s SOG (signature + photos). The POD PDF is attached to this email.',
          details,
          ...(isReceiverOnly ? {} : { cta: this.loginCta() }),
          attachments: params.attachments,
        });
        results.push({ ...result, to });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`POD finalized email failed for ${to}: ${message}`);
        results.push({ skipped: true, to, error: message });
      }
    }
    this.logger.log(
      `POD finalized emails: ${results.filter((r) => !r.skipped && !r.error).length}/${targets.size} delivered for job ${params.jobId}`,
    );
    return { sentTo: [...targets], results };
  }

  /**
   * M10 — after trip COMPLETED, role-scoped document emails (PRD + run-sheet spec):
   * - Sender: tax invoice (+ run sheet if hourly) (+ POD if available)
   * - Carrier: run sheet only (hourly records)
   * - Receiver: POD only
   */
  async notifyTripCompletionDocuments(params: {
    senderEmails: string[];
    carrierEmails: string[];
    receiverEmail?: string | null;
    receiverEmails?: string[];
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string | null;
    totalIncGstCents: number;
    taxInvoice?: {
      filename: string;
      content: Buffer;
      contentType?: string;
    } | null;
    runSheet?: {
      filename: string;
      content: Buffer;
      contentType?: string;
    } | null;
    pod?: {
      filename: string;
      content: Buffer;
      contentType?: string;
    } | null;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    type Attach = {
      filename: string;
      content: Buffer;
      contentType?: string;
    };
    const normalize = (emails: Array<string | null | undefined>) => {
      const set = new Set<string>();
      for (const e of emails) {
        if (e?.includes('@')) set.add(e.trim().toLowerCase());
      }
      return [...set];
    };

    const sendPack = async (opts: {
      to: string[];
      subject: string;
      title: string;
      intro: string;
      attachments: Attach[];
      includeTotal: boolean;
      includeLoginCta?: boolean;
    }) => {
      if (opts.to.length === 0 || opts.attachments.length === 0) {
        return { sentTo: [] as string[], results: [] as unknown[] };
      }
      const details: EmailDetailRow[] = [
        { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
        ...(opts.includeTotal
          ? [
              {
                label: 'Total (inc GST)',
                value: `A$${(params.totalIncGstCents / 100).toFixed(2)} AUD`,
              } satisfies EmailDetailRow,
            ]
          : []),
        {
          label: 'Attachments',
          value: opts.attachments.map((a) => a.filename).join(', '),
        },
      ];
      const results = [];
      for (const to of opts.to) {
        results.push(
          await this.sendBranded({
            to,
            subject: opts.subject,
            text: [
              `Trip completed for job ${params.jobTitle || jobRef}.`,
              `Documents attached: ${opts.attachments.map((a) => a.filename).join(', ')}.`,
            ].join('\n'),
            eyebrow: 'Trip complete',
            title: opts.title,
            intro: opts.intro,
            details,
            ...(opts.includeLoginCta === false ? {} : { cta: this.loginCta() }),
            attachments: opts.attachments,
          }),
        );
      }
      return { sentTo: opts.to, results };
    };

    const senderTo = normalize(params.senderEmails);
    const carrierTo = normalize(params.carrierEmails);
    const receiverTo = normalize([
      params.receiverEmail,
      ...(params.receiverEmails ?? []),
    ]);

    const senderAttach: Attach[] = [];
    if (params.taxInvoice) senderAttach.push(params.taxInvoice);
    if (params.runSheet) senderAttach.push(params.runSheet);
    if (params.pod) senderAttach.push(params.pod);

    const carrierAttach: Attach[] = [];
    if (params.runSheet) carrierAttach.push(params.runSheet);

    const receiverAttach: Attach[] = [];
    if (params.pod) receiverAttach.push(params.pod);

    const senderDocParts = [
      'tax invoice',
      params.runSheet ? 'hourly run sheet' : null,
      params.pod ? 'proof of delivery' : null,
    ].filter(Boolean) as string[];
    const senderDocList =
      senderDocParts.length <= 1
        ? senderDocParts[0] ?? 'documents'
        : senderDocParts.length === 2
          ? `${senderDocParts[0]} and ${senderDocParts[1]}`
          : `${senderDocParts.slice(0, -1).join(', ')}, and ${senderDocParts[senderDocParts.length - 1]}`;

    const sender = await sendPack({
      to: senderTo,
      subject: 'CLOX — tax invoice · trip complete',
      title: 'Tax invoice attached',
      intro: `The trip is complete. Your ${senderDocList} ${
        senderDocParts.length === 1 ? 'is' : 'are'
      } attached as PDF files.`,
      attachments: senderAttach,
      includeTotal: true,
    });

    const carrier = await sendPack({
      to: carrierTo,
      subject: 'CLOX — run sheet · trip complete',
      title: 'Run sheet attached',
      intro:
        'The trip is complete. The official run sheet is attached for your records.',
      attachments: carrierAttach,
      includeTotal: false,
    });

    const receiver = await sendPack({
      to: receiverTo,
      subject: 'CLOX — proof of delivery · trip complete',
      title: 'Proof of delivery attached',
      intro:
        'The delivery is complete. Your proof of delivery PDF is attached. No CLOX login is required.',
      attachments: receiverAttach,
      includeTotal: false,
      includeLoginCta: false,
    });

    return {
      sentTo: [...sender.sentTo, ...carrier.sentTo, ...receiver.sentTo],
      results: [...sender.results, ...carrier.results, ...receiver.results],
      byRole: {
        sender: sender.sentTo,
        carrier: carrier.sentTo,
        receiver: receiver.sentTo,
      },
    };
  }

  /** Notify Sender and Carrier when assigned driver completes site induction (status-only; no provider or URL). */
  async notifySiteInductionCompleted(params: {
    senderEmails: string[];
    carrierEmails: string[];
    jobId: string;
    jobRefCode?: string | null;
    jobTitle: string | null;
    driverName: string;
    completedAt: Date;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const completedStr = params.completedAt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Driver', value: params.driverName },
      { label: 'Site induction', value: 'Induction done' },
      { label: 'Completed at', value: completedStr },
    ];
    const targets = new Set<string>();
    for (const e of [...params.senderEmails, ...params.carrierEmails]) {
      if (e?.includes('@')) targets.add(e.trim().toLowerCase());
    }
    const results = await Promise.all(
      [...targets].map((to) =>
        this.sendBranded({
          to,
          subject: `CLOX — site induction completed (${jobRef})`,
          text: `${params.driverName} has completed the required site induction for ${params.jobTitle || jobRef} at ${completedStr}.`,
          eyebrow: 'Site induction',
          title: 'Site induction completed',
          intro: `${params.driverName} has marked the site induction as done for this shipment.`,
          details,
          cta: this.loginCta(),
        }),
      ),
    );
    return { sentTo: [...targets], results };
  }

  /** Pre-launch → Launch invitation email tailored by LeadType. */
  async sendLeadLaunchInviteEmail(params: {
    to: string;
    leadType:
      | 'REGISTRY_SENDER'
      | 'REGISTRY_CARRIER'
      | 'EOI_STATE_MASTER'
      | 'EOI_LOCAL_BDE'
      | 'INVESTOR';
    companyName?: string | null;
    state?: string | null;
    territory?: string | null;
  }): Promise<{ skipped: boolean; ctaUrl: string; subject: string }> {
    const email = params.to.trim().toLowerCase();
    const encodedEmail = encodeURIComponent(email);
    const greetingTarget = params.companyName?.trim()
      ? `${params.companyName.trim()} team`
      : 'there';
    const baseDetails: EmailDetailRow[] = [
      ...(params.companyName?.trim()
        ? [{ label: 'Company', value: params.companyName.trim() }]
        : []),
      { label: 'Registered Email', value: email },
      ...(params.state?.trim()
        ? [
            {
              label: 'Region',
              value: params.territory?.trim()
                ? `${params.state.trim()} · ${params.territory.trim()}`
                : params.state.trim(),
            },
          ]
        : []),
    ];

    if (params.leadType === 'REGISTRY_SENDER') {
      const ctaUrl = `${this.adminAppUrl()}/register/sender?email=${encodedEmail}`;
      const subject = 'CLOX is now live — activate your Sender account';
      const result = await this.sendBranded({
        to: email,
        subject,
        text: [
          `Hi ${greetingTarget},`,
          '',
          'Thank you for registering with CLOX during pre-launch. CLOX is now officially live for posting full-load freight jobs across Australia.',
          '',
          `Create your Sender account: ${ctaUrl}`,
          '',
          `Questions? Reply or contact ${EMAIL_BRAND.supportEmail}.`,
        ].join('\n'),
        eyebrow: 'Pre-launch invitation · Sender',
        title: "Welcome to CLOX — Australia's Digital Full-Load Freight Marketplace",
        intro: `Hi ${greetingTarget}, thank you for registering during our pre-launch. CLOX is now live — activate your Sender account to post full-load jobs and receive competitive bids from compliance-verified Australian carriers.`,
        details: baseDetails,
        nextSteps: [
          {
            title: 'Create your Sender account',
            body: 'Register with your business email and ABN — your email is pre-filled from your pre-launch registration.',
          },
          {
            title: 'Complete quick onboarding',
            body: 'Verify your business details so your account is ready to publish live freight jobs.',
          },
          {
            title: 'Post jobs & compare bids',
            body: 'Get transparent per-km and hourly bids from verified Australian transport companies.',
          },
        ],
        cta: { label: 'Create Sender Account →', href: ctaUrl },
      });
      return { skipped: result.skipped, ctaUrl, subject };
    }

    if (params.leadType === 'REGISTRY_CARRIER') {
      const ctaUrl = `${this.adminAppUrl()}/register/carrier?email=${encodedEmail}`;
      const subject = 'CLOX is now live — onboard your fleet & start bidding';
      const result = await this.sendBranded({
        to: email,
        subject,
        text: [
          `Hi ${greetingTarget},`,
          '',
          'Thank you for joining the CLOX pre-launch carrier registry. CLOX is now live and open for transport companies to onboard their fleet and drivers.',
          '',
          `Register as a Carrier: ${ctaUrl}`,
          '',
          `Questions? Reply or contact ${EMAIL_BRAND.supportEmail}.`,
        ].join('\n'),
        eyebrow: 'Pre-launch invitation · Carrier',
        title: 'CLOX is Live — Your Fleet Invitation is Ready',
        intro: `Hi ${greetingTarget}, thank you for registering during our pre-launch. CLOX is now live — onboard your transport company, vehicles, and drivers to start bidding on full-load freight jobs across Australia.`,
        details: baseDetails,
        nextSteps: [
          {
            title: 'Register your transport company',
            body: 'Sign up with your business email and ABN — your email is pre-filled from your pre-launch registration.',
          },
          {
            title: 'Upload compliance & fleet details',
            body: 'Add your vehicles, drivers, insurance documents, and Stripe payout details for fast approval.',
          },
          {
            title: 'Start bidding on live loads',
            body: 'Access transparent per-km and hourly full-load jobs protected by Australian minimum rate floors.',
          },
        ],
        cta: { label: 'Register as a Carrier →', href: ctaUrl },
      });
      return { skipped: result.skipped, ctaUrl, subject };
    }

    if (params.leadType === 'EOI_STATE_MASTER' || params.leadType === 'EOI_LOCAL_BDE') {
      const roleLabel =
        params.leadType === 'EOI_STATE_MASTER' ? 'State Master Admin' : 'Local BDE Partner';
      const cta = this.exploreCta();
      const subject = `CLOX is now live — your ${roleLabel} EOI update`;
      const result = await this.sendBranded({
        to: email,
        subject,
        text: [
          `Hi ${greetingTarget},`,
          '',
          `CLOX is officially live! Thank you for submitting your Expression of Interest for the ${roleLabel} program.`,
          `Our HQ team is onboarding partners by region and will follow up with your dedicated territory invite link. If you are ready to proceed now, please reply to ${EMAIL_BRAND.supportEmail}.`,
          '',
          `Visit CLOX: ${cta.href}`,
        ].join('\n'),
        eyebrow: `Pre-launch update · ${roleLabel}`,
        title: 'CLOX is Officially Live — Partner Onboarding Underway',
        intro: `Hi ${greetingTarget}, thank you for submitting your ${roleLabel} Expression of Interest during pre-launch. CLOX has officially launched, and our HQ team is progressing regional partner onboarding.`,
        details: [
          ...baseDetails,
          { label: 'Program', value: roleLabel },
        ],
        nextSteps: [
          {
            title: 'Territory review & confirmation',
            body: 'Our HQ team reviews your nominated state/territory and aligns onboarding timing.',
          },
          {
            title: 'Receive your personal invite link',
            body: 'Approved partners receive a secure one-time invite link to complete KYB and activate their portal.',
          },
          {
            title: 'Need priority onboarding?',
            body: `Reply directly to ${EMAIL_BRAND.supportEmail} with your availability and preferred territory.`,
          },
        ],
        cta,
      });
      return { skipped: result.skipped, ctaUrl: cta.href, subject };
    }

    const cta = this.exploreCta();
    const subject = 'CLOX is officially live — Pre-Launch Milestone Update';
    const result = await this.sendBranded({
      to: email,
      subject,
      text: [
        `Hi ${greetingTarget},`,
        '',
        'Thank you for your interest in CLOX during pre-launch. We are pleased to share that CLOX — Australia’s digital full-load freight marketplace — is now officially live.',
        '',
        `Visit CLOX: ${cta.href}`,
        `For investor updates or a walkthrough, contact ${EMAIL_BRAND.supportEmail}.`,
      ].join('\n'),
      eyebrow: 'Investor update',
      title: 'CLOX is Officially Live Across Australia',
      intro: `Hi ${greetingTarget}, thank you for following our pre-launch journey. We are excited to share that CLOX has officially transitioned from pre-launch to live marketplace operations.`,
      details: baseDetails,
      nextSteps: [
        {
          title: 'Live marketplace launch',
          body: 'Senders and compliance-verified Australian carriers are now onboarding and transacting on CLOX.',
        },
        {
          title: 'Request an investor briefing',
          body: `Reach out to ${EMAIL_BRAND.supportEmail} anytime for launch metrics or a live platform walkthrough.`,
        },
      ],
      cta,
    });
    return { skipped: result.skipped, ctaUrl: cta.href, subject };
  }

  /** M10 Phase D — breakdown / exception report PDF attached */
  async notifyBreakdownReport(params: {
    carrierEmails: string[];
    senderEmail: string | null;
    driverEmail: string | null;
    jobId: string;

    jobRefCode?: string | null;
    jobTitle: string | null;
    kind: string;
    exceptionId: string;
    attachments?: Array<{
      filename: string;
      content: Buffer;
      contentType?: string;
    }>;
  }) {
    const jobRef = await this.resolveJobRef(params.jobId, params.jobRefCode);
    const details: EmailDetailRow[] = [
      { label: 'Job', value: params.jobTitle || jobRef },
      { label: 'Job ID', value: jobRef },
      { label: 'Exception', value: params.kind },
      { label: 'Report id', value: params.exceptionId.slice(0, 8) },
    ];
    const targets = new Set<string>();
    for (const e of params.carrierEmails) {
      if (e?.includes('@')) targets.add(e.trim().toLowerCase());
    }
    if (params.senderEmail?.includes('@')) {
      targets.add(params.senderEmail.trim().toLowerCase());
    }
    if (params.driverEmail?.includes('@')) {
      targets.add(params.driverEmail.trim().toLowerCase());
    }
    const results = await Promise.all(
      [...targets].map((to) =>
        this.sendBranded({
          to,
          subject: 'CLOX — trip exception report (PDF attached)',
          text: `Exception report generated for job ${params.jobTitle || jobRef} (${params.kind}). PDF attached.`,
          eyebrow: 'Exception report',
          title: 'Breakdown / exception report',
          intro:
            'A driver exception report PDF is attached. Review the report and take the next carrier action in CLOX.',
          details,
          cta: this.loginCta(),
          attachments: params.attachments,
        }),
      ),
    );
    return { sentTo: [...targets], results };
  }
}
