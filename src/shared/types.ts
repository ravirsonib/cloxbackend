import { z } from 'zod';
import {
  MAX_JOB_CHARGEABLE_WEIGHT_KG,
  MAX_JOB_DEAD_WEIGHT_KG,
  MAX_JOB_HEIGHT_CM,
  MAX_JOB_LENGTH_CM,
  MAX_JOB_WIDTH_CM,
  chargeableWeightKg,
} from './job-cargo.limits';
import { buildStopLoadProfile } from './job-stop-load';
import {
  TRIP_SAFETY_CHECK_ITEM_IDS,
  hasAllTripSafetyCheckItems,
} from './trip-safety-checklist';

export {
  NHVR_FATIGUE_GUIDE_URL,
  NHVR_VEHICLE_SAFETY_GUIDE_URL,
  TRIP_SAFETY_CHECK_ITEM_IDS,
  formatTripSafetyNotes,
  hasAllTripSafetyCheckItems,
  isTripSafetyCheckItemId,
  type TripSafetyCheckItemId,
} from './trip-safety-checklist';

export const LeadType = {
  REGISTRY_SENDER: 'REGISTRY_SENDER',
  REGISTRY_CARRIER: 'REGISTRY_CARRIER',
  EOI_STATE_MASTER: 'EOI_STATE_MASTER',
  EOI_LOCAL_BDE: 'EOI_LOCAL_BDE',
  INVESTOR: 'INVESTOR',
} as const;

export type LeadType = (typeof LeadType)[keyof typeof LeadType];

export const LeadStatus = {
  NEW: 'NEW',
  CONTACTED: 'CONTACTED',
  QUALIFIED: 'QUALIFIED',
  INVITED: 'INVITED',
  ONBOARDED: 'ONBOARDED',
  REJECTED: 'REJECTED',
  DUPLICATE: 'DUPLICATE',
  UNDER_REVIEW: 'UNDER_REVIEW',
  KYB_PENDING: 'KYB_PENDING',
  EXECUTIVE_REVIEW: 'EXECUTIVE_REVIEW',
  APPROVED: 'APPROVED',
  AGREEMENT_SENT: 'AGREEMENT_SENT',
  PROVISIONED: 'PROVISIONED',
} as const;

export type LeadStatus = (typeof LeadStatus)[keyof typeof LeadStatus];

export const AdminRole = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  STATE_MASTER: 'STATE_MASTER',
  LOCAL_BDE: 'LOCAL_BDE',
} as const;

export type AdminRole = (typeof AdminRole)[keyof typeof AdminRole];

export const PlatformRole = {
  SENDER: 'SENDER',
  TRANSPORT_COMPANY: 'TRANSPORT_COMPANY',
  DRIVER: 'DRIVER',
} as const;

export type PlatformRole = (typeof PlatformRole)[keyof typeof PlatformRole];

/** All six Phase 1 login roles. */
export const AppRole = {
  ...AdminRole,
  ...PlatformRole,
} as const;

export type AppRole = (typeof AppRole)[keyof typeof AppRole];

export const ADMIN_ROLES: AdminRole[] = [
  AdminRole.SUPER_ADMIN,
  AdminRole.STATE_MASTER,
  AdminRole.LOCAL_BDE,
];

export function isAdminRole(role: string): role is AdminRole {
  return (ADMIN_ROLES as string[]).includes(role);
}

/** Logged-in product + lead locales (api + admin). */
export const SUPPORTED_LOCALES = ['en', 'hi', 'pa'] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: AppLocale = 'en';

export const Locale = {
  en: 'en',
  hi: 'hi',
  pa: 'pa',
} as const;

export type Locale = (typeof Locale)[keyof typeof Locale];

export function isAppLocale(value: string | null | undefined): value is AppLocale {
  return !!value && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

export function normalizeAppLocale(value: string | null | undefined): AppLocale {
  if (value?.startsWith('hi')) return 'hi';
  if (value?.startsWith('pa')) return 'pa';
  return DEFAULT_LOCALE;
}

export const AuditAction = {
  LEAD_CREATED: 'lead.created',
  LEAD_STATUS_CHANGED: 'lead.status_changed',
  LEAD_UPDATED: 'lead.updated',
  LEAD_NOTE_ADDED: 'lead.note_added',
  LEAD_DELETED: 'lead.deleted',
  LEAD_LAUNCH_INVITE_SENT: 'lead.launch_invite_sent',
  AUTH_OTP_REQUESTED: 'auth.otp_requested',
  AUTH_OTP_VERIFIED: 'auth.otp_verified',
  AUTH_OTP_FAILED: 'auth.otp_failed',
  AUTH_TOKEN_REFRESHED: 'auth.token_refreshed',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_SESSION_REVOKED: 'auth.session_revoked',
  AUTH_STEP_UP_REQUESTED: 'auth.step_up_requested',
  AUTH_STEP_UP_VERIFIED: 'auth.step_up_verified',
  ADMIN_PROVISIONED: 'admin.provisioned',
  ADMIN_INVITED: 'admin.invited',
  ADMIN_INVITE_RESENT: 'admin.invite_resent',
  ADMIN_INVITE_ACCEPTED: 'admin.invite_accepted',
  ADMIN_PARTNER_SUBMITTED: 'admin.partner_submitted',
  ADMIN_PARTNER_ACTIVATED: 'admin.partner_activated',
  ADMIN_SCOPE_CHANGED: 'admin.scope_changed',
  ADMIN_COACHING_NOTE_ADDED: 'admin.coaching_note_added',
  DOC_UPLOAD_INTENT: 'document.upload_intent',
  DOC_UPLOADED: 'document.uploaded',
  DOC_CONFIRMED: 'document.confirmed',
  COMPLIANCE_SUBMITTED: 'compliance.submitted',
  COMPLIANCE_APPROVED: 'compliance.approved',
  COMPLIANCE_REJECTED: 'compliance.rejected',
  COMPLIANCE_INFO_REQUESTED: 'compliance.info_requested',
  COMPLIANCE_ESCALATED: 'compliance.escalated',
  COMPLIANCE_DOC_EXPIRED: 'compliance.doc_expired',
  ABR_MANUAL_VERIFIED: 'compliance.abr_manual_verified',
  COMPANY_SUSPENDED: 'company.suspended',
  COMPANY_REACTIVATED: 'company.reactivated',
  COMPANY_DELETED: 'company.deleted',
  COMPANY_INVITE_SENT: 'company.invite_sent',
  COMPANY_INVITE_RESENT: 'company.invite_resent',
  COMPANY_INVITE_ACCEPTED: 'company.invite_accepted',
  COMPANY_REFERRER_REASSIGNED: 'company.referrer_reassigned',
  COMPANY_PROFILE_SELF_UPDATED: 'company.profile_self_updated',
  COMPANY_PROFILE_CHANGE_REQUESTED: 'company.profile_change_requested',
  COMPANY_PROFILE_CHANGE_APPLIED: 'company.profile_change_applied',
  PROSPECT_CREATED: 'prospect.created',
  PROSPECT_UPDATED: 'prospect.updated',
  SENDER_REGISTERED: 'sender.registered',
  SENDER_PROFILE_UPDATED: 'sender.profile_updated',
  SENDER_PAYMENT_SETUP: 'sender.payment_setup',
  SENDER_PAYMENT_READY: 'sender.payment_ready',
  SENDER_ACTIVATED: 'sender.activated',
  CARRIER_REGISTERED: 'carrier.registered',
  CARRIER_PROFILE_UPDATED: 'carrier.profile_updated',
  CARRIER_CONNECT_SETUP: 'carrier.connect_setup',
  CARRIER_CONNECT_READY: 'carrier.connect_ready',
  CARRIER_CONNECT_MANAGE_OPENED: 'carrier.connect_manage_opened',
  CARRIER_VEHICLE_ADDED: 'carrier.vehicle_added',
  CARRIER_VEHICLE_UPDATED: 'carrier.vehicle_updated',
  CARRIER_VEHICLE_DISABLED: 'carrier.vehicle_disabled',
  CARRIER_VEHICLE_RETIRED: 'carrier.vehicle_retired',
  CARRIER_VEHICLE_REACTIVATED: 'carrier.vehicle_reactivated',
  CARRIER_VEHICLE_DELETED: 'carrier.vehicle_deleted',
  CARRIER_FLEET_PLUS_TRIAL_STARTED: 'carrier.fleet_plus.trial_started',
  CARRIER_FLEET_PLUS_UPDATED: 'carrier.fleet_plus.updated',
  CARRIER_VEHICLE_COST_PROFILE_UPDATED: 'carrier.vehicle.cost_profile_updated',
  CARRIER_VEHICLE_FUEL_LOGGED: 'carrier.vehicle.fuel_logged',
  CARRIER_VEHICLE_COST_LOGGED: 'carrier.vehicle.cost_logged',
  CARRIER_VEHICLE_MAINTENANCE_OPENED: 'carrier.vehicle.maintenance_opened',
  CARRIER_VEHICLE_MAINTENANCE_CLEARED: 'carrier.vehicle.maintenance_cleared',
  CARRIER_VEHICLE_SERVICE_LOGGED: 'carrier.vehicle.service_logged',
  CARRIER_DRIVER_INVITED: 'carrier.driver_invited',
  CARRIER_DRIVER_INVITE_RESENT: 'carrier.driver_invite_resent',
  CARRIER_DRIVER_DISABLED: 'carrier.driver_disabled',
  CARRIER_DRIVER_REACTIVATED: 'carrier.driver_reactivated',
  CARRIER_DRIVER_DELETED: 'carrier.driver_deleted',
  CARRIER_DRIVER_SCOPE_UPDATED: 'carrier.driver.scope_updated',
  CARRIER_CAPABILITIES_UPDATED: 'carrier.capabilities_updated',
  CARRIER_ACTIVATED: 'carrier.activated',
  DRIVER_INVITE_ACCEPTED: 'driver.invite_accepted',
  DRIVER_PROFILE_SUBMITTED: 'driver.profile_submitted',
  DRIVER_ACTIVATED: 'driver.activated',
  DRIVER_SUSPENDED: 'driver.suspended',
  JOB_CREATED: 'job.created',
  JOB_UPDATED: 'job.updated',
  JOB_PUBLISHED: 'job.published',
  JOB_DELETED: 'job.deleted',
  JOB_CANCELLED: 'job.cancelled',
  PROPOSAL_SUBMITTED: 'proposal.submitted',
  PROPOSAL_WITHDRAWN: 'proposal.withdrawn',
  PROPOSAL_ACCEPTED: 'proposal.accepted',
  PROPOSAL_EXPIRED_CONFLICT: 'proposal.expired_conflict',
  PAYMENT_INTENT_CREATED: 'payment.intent_created',
  PAYMENT_SUCCEEDED: 'payment.succeeded',
  PAYMENT_FAILED: 'payment.failed',
  PAYMENT_TRANSFER_CREATED: 'payment.transfer_created',
  PAYMENT_TRANSFER_REVERSED: 'payment.transfer_reversed',
  PAYMENT_REFUND_CREATED: 'payment.refund_created',
  ASSIGNMENT_LOCKED: 'assignment.locked',
  ASSIGNMENT_REASSIGNED: 'assignment.reassigned',
  EXCEPTION_OPENED: 'exception.opened',
  EXCEPTION_NOTIFIED: 'exception.notified',
  EXCEPTION_REASSIGNED: 'exception.reassigned',
  EXCEPTION_REPLACEMENT_PROPOSED: 'exception.replacement_proposed',
  EXCEPTION_REPLACEMENT_APPROVED: 'exception.replacement_approved',
  EXCEPTION_REPLACEMENT_REJECTED: 'exception.replacement_rejected',
  EXCEPTION_ESCALATED: 'exception.escalated',
  EXCEPTION_RELEASED: 'exception.released',
  EXCEPTION_RESOLVED: 'exception.resolved',
  EXCEPTION_PERFORMANCE_STUB: 'exception.performance_stub',
  CARRIER_PERFORMANCE_UPDATED: 'carrier.performance_updated',
  CARRIER_RELIABILITY_RECOVERED: 'carrier.reliability_recovered',
  EXCEPTION_RELISTED: 'exception.relisted',
  DRIVER_SCHEDULE_CREATED: 'driver_schedule.created',
  DRIVER_SCHEDULE_REVIEWED: 'driver_schedule.reviewed',
  DRIVER_SCHEDULE_CANCELLED: 'driver_schedule.cancelled',
  DRIVER_SCHEDULE_DOCUMENT_ATTACHED: 'driver_schedule.document_attached',
  PLATFORM_SETTINGS_UPDATED: 'platform.settings_updated',
  GEOGRAPHY_REGION_UPDATED: 'geography.region_updated',
  VEHICLE_CLASS_CREATED: 'vehicle_class.created',
  VEHICLE_CLASS_UPDATED: 'vehicle_class.updated',
  VEHICLE_CLASS_DELETED: 'vehicle_class.deleted',
  REVENUE_SPLIT_DRAFTED: 'policy.revenue_split.drafted',
  REVENUE_SPLIT_PUBLISHED: 'policy.revenue_split.published',
  REVENUE_SPLIT_OVERRIDE_PUBLISHED: 'policy.revenue_split.override_published',
  REVENUE_SPLIT_ADMIN_PACKAGE_PUBLISHED: 'policy.revenue_split.admin_package_published',
  COMPANY_REVENUE_UPLIFT_PUBLISHED: 'company.revenue_uplift.published',
  COMPANY_SENDER_FEE_OVERRIDE_PUBLISHED: 'company.sender_fee_override.published',
  REFUND_STUB: 'payment.refund_stub',
  TRIP_CREATED: 'trip.created',
  TRIP_INDUCTION_CONFIRMED: 'trip.induction_confirmed',
  TRIP_SAFETY_PASSED: 'trip.safety_passed',
  TRIP_SAFETY_FAILED: 'trip.safety_failed',
  TRIP_MASS_CHECKED: 'trip.mass_checked',
  TRIP_STARTED: 'trip.started',
  TRIP_ODOMETER_DISCREPANCY: 'trip.odometer_discrepancy',
  TRIP_BREAK_TOGGLED: 'trip.break_toggled',
  TRIP_LOCATION: 'trip.location',
  TRIP_GEOFENCE_ENTER: 'trip.geofence_enter',
  TRIP_GEOFENCE_EXIT: 'trip.geofence_exit',
  TRIP_APPROACHING_NOTIFIED: 'trip.approaching_notified',
  TRIP_AT_DROPOFF_NOTIFIED: 'trip.at_dropoff_notified',
  POD_SIGNED_ON_SOG: 'pod.signed_on_sog',
  POD_FINALIZED: 'pod.finalized',
  POD_PDF_GENERATED: 'pod.pdf_generated',
  TRIP_BREAKDOWN_PDF_GENERATED: 'trip.breakdown_pdf_generated',
  TAX_INVOICE_GENERATED: 'invoice.tax_generated',
  RUN_SHEET_GENERATED: 'trip.run_sheet_generated',
  TRIP_COMPLETED: 'trip.completed',
  SURCHARGE_CREATED: 'surcharge.created',
  SURCHARGE_PAID: 'surcharge.paid',
  SURCHARGE_WAIVED: 'surcharge.waived',
  PUSH_STUB: 'notify.push_stub',
  DISPUTE_OPENED: 'dispute.opened',
  DISPUTE_TRIAGED: 'dispute.triaged',
  DISPUTE_ESCALATED: 'dispute.escalated',
  DISPUTE_ASSIGNED: 'dispute.assigned',
  DISPUTE_RESOLVED: 'dispute.resolved',
  DISPUTE_CLOSED_LOCAL: 'dispute.closed_local',
  SETTLEMENT_CYCLE_RUN: 'settlement.cycle_run',
  RECONCILIATION_RUN: 'settlement.reconciliation_run',
  FINANCE_LEDGER_EXPORTED: 'finance.ledger_exported',
  CARRIER_IDENTITY_REVEALED: 'job.carrier_identity_revealed',
  RCTI_TEMPLATE_PUBLISHED: 'rcti.template_published',
  RCTI_AGREEMENT_ACCEPTED: 'rcti.agreement_accepted',
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

const honeypotField = z.string().max(200).optional();
const localeField = z.enum(SUPPORTED_LOCALES).default(DEFAULT_LOCALE);

export const updateLocaleSchema = z.object({
  locale: z.enum(SUPPORTED_LOCALES),
});
export type UpdateLocaleInput = z.infer<typeof updateLocaleSchema>;

export const translationPreviewSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  targetLocale: z.enum(SUPPORTED_LOCALES),
  sourceLocale: z.enum(SUPPORTED_LOCALES).optional(),
});
export type TranslationPreviewInput = z.infer<typeof translationPreviewSchema>;
const abnField = z
  .string()
  .trim()
  .regex(/^\d{2}\s?\d{3}\s?\d{3}\s?\d{3}$|^\d{9,11}$/, 'Invalid ABN format');
const emailField = z
  .string()
  .trim()
  .email()
  .transform((value) => value.toLowerCase());

const PHONE_MESSAGE = 'Enter a valid Australian phone number (e.g. 04xx xxx xxx or +61…)';

/** AU-friendly phone: formatting chars only; rejects letters/junk; +61 or 0… digits. */
const phoneField = z
  .string()
  .trim()
  .min(8, PHONE_MESSAGE)
  .max(30, PHONE_MESSAGE)
  .refine((value) => /^[+\d\s().\-]+$/.test(value), PHONE_MESSAGE)
  .refine((value) => {
    const digits = value.replace(/\D/g, '');
    if (/^61\d{8,10}$/.test(digits)) return true;
    if (/^0\d{8,10}$/.test(digits)) return true;
    return false;
  }, PHONE_MESSAGE);

const ORG_NAME_MESSAGE =
  'Use letters, numbers, and common punctuation only (e.g. Pty Ltd, & Co.)';
const PERSON_NAME_MESSAGE = 'Use letters and common name punctuation only';

function organizationNameField(min = 2, max = 200) {
  return z
    .string()
    .trim()
    .min(min)
    .max(max)
    .regex(/^[\p{L}\p{N}][\p{L}\p{N}\s.'&\-()/]*$/u, ORG_NAME_MESSAGE);
}

function personNameField(min = 2, max = 120) {
  return z
    .string()
    .trim()
    .min(min)
    .max(max)
    .regex(/^[\p{L}][\p{L}\s.'\-]*$/u, PERSON_NAME_MESSAGE);
}

const acceptedTrue = z.preprocess(
  (value) => value === true || value === 'true' || value === 'on' || value === 1 || value === '1',
  z.literal(true),
);

export const leadTypeSchema = z.enum([
  LeadType.REGISTRY_SENDER,
  LeadType.REGISTRY_CARRIER,
  LeadType.EOI_STATE_MASTER,
  LeadType.EOI_LOCAL_BDE,
  LeadType.INVESTOR,
]);

export const leadStatusSchema = z.enum([
  LeadStatus.NEW,
  LeadStatus.CONTACTED,
  LeadStatus.QUALIFIED,
  LeadStatus.INVITED,
  LeadStatus.ONBOARDED,
  LeadStatus.REJECTED,
  LeadStatus.DUPLICATE,
  LeadStatus.UNDER_REVIEW,
  LeadStatus.KYB_PENDING,
  LeadStatus.EXECUTIVE_REVIEW,
  LeadStatus.APPROVED,
  LeadStatus.AGREEMENT_SENT,
  LeadStatus.PROVISIONED,
]);

export const registrySenderSchema = z.object({
  userType: z.literal('sender'),
  companyLegalName: organizationNameField(),
  abn: abnField,
  shippingOrigin: z.string().trim().min(2).max(120),
  operationalModels: z.array(z.string().min(1)).min(1),
  biddingType: z.array(z.string().min(1)).min(1),
  monthlyVolume: z.string().trim().min(1),
  infraAcknowledged: z.array(z.string()).default([]),
  email: emailField,
  phone: phoneField,
  locale: localeField,
  source: z.string().trim().max(200).optional(),
  honeypot: honeypotField,
});

export const registryCarrierSchema = z.object({
  userType: z.literal('carrier'),
  fleetEntityName: organizationNameField(2, 200),
  abn: abnField,
  depotState: z.string().trim().min(2).max(80),
  fleetComposition: z.array(z.string().min(1)).min(1),
  capabilities: z.array(z.string()).default([]),
  complianceAuthorized: acceptedTrue,
  infraAcknowledged: z.array(z.string()).default([]),
  email: emailField,
  phone: phoneField,
  locale: localeField,
  source: z.string().trim().max(200).optional(),
  honeypot: honeypotField,
});

export const registryLeadSchema = z.discriminatedUnion('userType', [
  registrySenderSchema,
  registryCarrierSchema,
]);

export type RegistryLeadInput = z.infer<typeof registryLeadSchema>;

export const eoiLeadSchema = z.object({
  role: z.enum(['state_master', 'local_bde']),
  targetState: z.string().trim().min(2).max(80),
  targetTerritory: z.string().trim().min(2).max(120),
  fullLegalName: personNameField(),
  companyName: organizationNameField(),
  abn: abnField,
  acn: z.string().trim().max(20).optional(),
  email: emailField,
  phone: phoneField,
  corporateAddress: z.string().trim().min(5).max(300),
  networkExperience: z.string().trim().min(10).max(4000),
  executionStrategy: z.string().trim().min(10).max(4000),
  declarationAccepted: acceptedTrue,
  locale: localeField,
  source: z.string().trim().max(200).optional(),
  honeypot: honeypotField,
});

export type EoiLeadInput = z.infer<typeof eoiLeadSchema>;

export const investorClassificationSchema = z.enum([
  'sophisticated_investor',
  'professional_investor',
  'strategic_industry_partner',
]);

export const capitalAllocationSchema = z.enum([
  '25000_99999',
  '100000_249999',
  '250000_499999',
  '500000_plus',
]);

export const ecosystemFocusSchema = z.enum([
  'pure_financial_growth',
  'strategic_carrier_fleet',
  'enterprise_sender_pipeline',
  'regional_admin_network',
]);

export const investorLeadSchema = z.object({
  fullNameOrEntity: organizationNameField(2, 200),
  contactPersonName: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim().length === 0 ? undefined : value,
    personNameField(2, 120).optional(),
  ),
  email: emailField,
  phone: phoneField,
  abn: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim().length === 0 ? undefined : value,
    abnField.optional(),
  ),
  acn: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim().length === 0 ? undefined : value,
    z.string().trim().max(20).optional(),
  ),
  residence: z.string().trim().min(2).max(120),
  investorClassifications: z.array(investorClassificationSchema).min(1),
  capitalAllocation: capitalAllocationSchema,
  ecosystemFocus: ecosystemFocusSchema,
  strategicNotes: z.string().trim().min(10).max(4000),
  authorizedName: personNameField(2, 120),
  declarationAccepted: acceptedTrue,
  locale: localeField,
  source: z.string().trim().max(200).optional(),
  honeypot: honeypotField,
});

export type InvestorLeadInput = z.infer<typeof investorLeadSchema>;

export const createLeadResponseSchema = z.object({
  id: z.string().uuid(),
  type: leadTypeSchema,
  status: leadStatusSchema,
  createdAt: z.string().datetime(),
  warnings: z.array(z.string()).optional(),
  possibleDuplicate: z.boolean().optional(),
});

export type CreateLeadResponse = z.infer<typeof createLeadResponseSchema>;

export const otpRequestSchema = z.object({
  email: emailField.optional(),
  phone: z
    .string()
    .trim()
    .min(8)
    .max(32)
    .optional(),
  deviceLabel: z.string().trim().max(120).optional(),
}).refine((value) => Boolean(value.email || value.phone), {
  message: 'email or phone is required',
});

export type OtpRequestInput = z.infer<typeof otpRequestSchema>;

export const otpVerifySchema = z.object({
  email: emailField.optional(),
  phone: z.string().trim().min(8).max(32).optional(),
  code: z.string().trim().regex(/^\d{4,8}$/),
  deviceLabel: z.string().trim().max(120).optional(),
}).refine((value) => Boolean(value.email || value.phone), {
  message: 'email or phone is required',
});

export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;

const principalScopeSchema = z.object({
  scopeType: z.enum(['STATE', 'LOCAL']),
  regionCode: z.string().nullable(),
  territoryCode: z.string().nullable(),
});

export const authPrincipalSchema = z.object({
  kind: z.enum(['admin', 'user']),
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string().nullable(),
  role: z.enum([
    AppRole.SUPER_ADMIN,
    AppRole.STATE_MASTER,
    AppRole.LOCAL_BDE,
    AppRole.SENDER,
    AppRole.TRANSPORT_COMPANY,
    AppRole.DRIVER,
  ]),
  scopes: z.array(principalScopeSchema).optional(),
});

export type AuthPrincipalDto = z.infer<typeof authPrincipalSchema>;

export const authTokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.string(),
  sessionId: z.string().uuid(),
  principal: authPrincipalSchema,
  /** Phase 0 admin UI compat — present when kind=admin */
  admin: z
    .object({
      id: z.string().uuid(),
      email: z.string().email(),
      name: z.string().nullable(),
      role: z.enum([
        AdminRole.SUPER_ADMIN,
        AdminRole.STATE_MASTER,
        AdminRole.LOCAL_BDE,
      ]),
    })
    .optional(),
});

export type AuthTokens = z.infer<typeof authTokensSchema>;

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(20).optional(),
});

export type RefreshTokenInput = z.infer<typeof refreshTokenSchema>;

export const logoutSchema = z.object({
  refreshToken: z.string().min(20).optional(),
  allDevices: z.boolean().optional().default(false),
});

export type LogoutInput = z.infer<typeof logoutSchema>;

/** Super invites State Master / Local BDE (replaces instant-active provision). */
export const inviteAdminSchema = z
  .object({
    email: emailField,
    name: z.string().trim().min(1).max(120).optional(),
    phone: phoneField.optional(),
    role: z.enum([AdminRole.STATE_MASTER, AdminRole.LOCAL_BDE]),
    regionCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2,3}$/),
    territoryCode: z
      .string()
      .trim()
      .toUpperCase()
      .max(32)
      .optional(),
    leadId: z.string().uuid().optional(),
    companyName: z.string().trim().min(2).max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.role === AdminRole.LOCAL_BDE && !value.territoryCode) {
      ctx.addIssue({
        code: 'custom',
        path: ['territoryCode'],
        message: 'territoryCode is required for LOCAL_BDE',
      });
    }
  });

export type InviteAdminInput = z.infer<typeof inviteAdminSchema>;

/** @deprecated Use inviteAdminSchema — kept as alias for API compatibility. */
export const provisionAdminSchema = inviteAdminSchema;
export type ProvisionAdminInput = InviteAdminInput;

export const resendAdminInviteSchema = z.object({
  email: emailField,
});
export type ResendAdminInviteInput = z.infer<typeof resendAdminInviteSchema>;

export const adminAcceptInviteSchema = z.object({
  token: z.string().trim().min(16).max(200),
});
export type AdminAcceptInviteInput = z.infer<typeof adminAcceptInviteSchema>;

export const partnerOnboardingUpdateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  phone: phoneField.optional(),
  companyName: z.string().trim().min(2).max(200).optional(),
  abn: abnField.optional(),
  acn: z.string().trim().max(20).optional(),
  corporateAddress: z.string().trim().min(5).max(500).optional(),
  networkExperience: z.string().trim().min(10).max(4000).optional(),
  executionStrategy: z.string().trim().min(10).max(4000).optional(),
});
export type PartnerOnboardingUpdateInput = z.infer<typeof partnerOnboardingUpdateSchema>;

export const partnerOnboardingSubmitSchema = z.object({
  documentIds: z.array(z.string().uuid()).min(1).max(20),
  declarationAccuracy: z.literal(true),
  declarationNda: z.literal(true),
  declarationNonCompete: z.literal(true),
});
export type PartnerOnboardingSubmitInput = z.infer<typeof partnerOnboardingSubmitSchema>;

export const stepUpVerifySchema = z.object({
  code: z.string().trim().regex(/^\d{4,8}$/),
});

export type StepUpVerifyInput = z.infer<typeof stepUpVerifySchema>;

export const adminLeadListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  type: leadTypeSchema.optional(),
  status: leadStatusSchema.optional(),
  q: z.string().trim().max(200).optional(),
  priority: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((value) => {
      if (value === undefined) return undefined;
      if (typeof value === 'boolean') return value;
      return value === 'true';
    }),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export type AdminLeadListQuery = z.infer<typeof adminLeadListQuerySchema>;

export const updateLeadSchema = z
  .object({
    status: leadStatusSchema.optional(),
    priority: z.boolean().optional(),
    assigneeId: z.string().uuid().nullable().optional(),
  })
  .refine(
    (value) =>
      value.status !== undefined ||
      value.priority !== undefined ||
      value.assigneeId !== undefined,
    { message: 'At least one field is required' },
  );

export type UpdateLeadInput = z.infer<typeof updateLeadSchema>;

export const createLeadNoteSchema = z.object({
  body: z.string().trim().min(1).max(5000),
});

export type CreateLeadNoteInput = z.infer<typeof createLeadNoteSchema>;

export const adminCreateLeadSchema = z.object({
  type: leadTypeSchema,
  email: z.string().trim().email().max(254),
  companyName: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(40).optional(),
  abn: z.string().trim().max(20).optional(),
  state: z.string().trim().max(20).optional(),
  territory: z.string().trim().max(100).optional(),
  source: z.string().trim().max(100).optional(),
  priority: z.boolean().optional(),
});

export type AdminCreateLeadInput = z.infer<typeof adminCreateLeadSchema>;

export const adminBulkLeadInviteSchema = z.object({
  type: leadTypeSchema.optional(),
  status: leadStatusSchema.optional(),
  q: z.string().trim().max(200).optional(),
  leadIds: z.array(z.string().uuid()).max(500).optional(),
  includeAlreadyInvited: z.boolean().optional().default(false),
});

export type AdminBulkLeadInviteInput = z.infer<typeof adminBulkLeadInviteSchema>;

export const adminAuditQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  action: z.string().trim().max(100).optional(),
  leadId: z.string().uuid().optional(),
});

export type AdminAuditQuery = z.infer<typeof adminAuditQuerySchema>;

export const adminLeadExportQuerySchema = z.object({
  type: leadTypeSchema.optional(),
  status: leadStatusSchema.optional(),
  q: z.string().trim().max(200).optional(),
});

export type AdminLeadExportQuery = z.infer<typeof adminLeadExportQuerySchema>;

export const companyTypeSchema = z.enum(['SENDER', 'CARRIER']);
export type CompanyTypeFilter = z.infer<typeof companyTypeSchema>;

export const companyStatusSchema = z.enum([
  'DRAFT',
  'PENDING_VERIFICATION',
  'PENDING_REVIEW',
  'INFO_REQUESTED',
  'PENDING_PAYMENT',
  'PENDING_COMPLIANCE_DOCS',
  'PENDING_SETTLEMENT_SETUP',
  'PENDING_FLEET_READINESS',
  'ACTIVE',
  'BID_ELIGIBLE',
  'SUSPENDED',
  'REJECTED',
]);
export type CompanyStatusFilter = z.infer<typeof companyStatusSchema>;

export const adminDashboardQuerySchema = z.object({
  period: z.enum(['today', 'week', 'month', '30d', 'year', 'all']).optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
});

export type AdminDashboardQuery = z.infer<typeof adminDashboardQuerySchema>;

export const financeQuerySchema = z.object({
  period: z.enum(['today', 'week', 'month', '30d', 'quarter', 'year', 'all']).optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  regionCode: z.string().trim().optional(),
  companyId: z.string().uuid().optional(),
  status: z.string().trim().optional(),
});

export type FinanceQuery = z.infer<typeof financeQuerySchema>;

export const adminCompanyListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  /** Marketplace customer kind; omit → service defaults to CARRIER. */
  type: companyTypeSchema.optional(),
  status: companyStatusSchema.optional(),
  regionCode: z.string().trim().max(16).optional(),
  q: z.string().trim().max(200).optional(),
  /** When true, only companies with an active custom uplift / fee override. */
  hasCustomPolicy: z.coerce.boolean().optional(),
});

export type AdminCompanyListQuery = z.infer<typeof adminCompanyListQuerySchema>;

/** Super Admin soft-disable (suspend) company + cascade users/drivers/vehicles. */
export const disableCompanySchema = z.object({
  reason: z.string().trim().min(3).max(500),
  note: z.string().trim().max(2000).optional(),
});
export type DisableCompanyInput = z.infer<typeof disableCompanySchema>;

export const ComplianceDocType = {
  ABN_EXTRACT: 'ABN_EXTRACT',
  GOVERNMENT_ID: 'GOVERNMENT_ID',
  SELFIE: 'SELFIE',
  DRIVER_LICENCE: 'DRIVER_LICENCE',
  VEHICLE_REGO: 'VEHICLE_REGO',
  RWC: 'RWC',
  PUBLIC_LIABILITY: 'PUBLIC_LIABILITY',
  CARGO_INSURANCE: 'CARGO_INSURANCE',
  INSURANCE: 'INSURANCE',
  NHVR: 'NHVR',
  BFM_CERTIFICATE: 'BFM_CERTIFICATE',
  DG_LICENCE: 'DG_LICENCE',
  MASTER_ADMIN_AGREEMENT: 'MASTER_ADMIN_AGREEMENT',
  OTHER: 'OTHER',
} as const;

export type ComplianceDocType = (typeof ComplianceDocType)[keyof typeof ComplianceDocType];

export const createUploadIntentSchema = z.object({
  companyId: z.string().uuid(),
  docType: z.enum([
    ComplianceDocType.ABN_EXTRACT,
    ComplianceDocType.GOVERNMENT_ID,
    ComplianceDocType.SELFIE,
    ComplianceDocType.DRIVER_LICENCE,
    ComplianceDocType.VEHICLE_REGO,
    ComplianceDocType.RWC,
    ComplianceDocType.PUBLIC_LIABILITY,
    ComplianceDocType.CARGO_INSURANCE,
    ComplianceDocType.INSURANCE,
    ComplianceDocType.NHVR,
    ComplianceDocType.BFM_CERTIFICATE,
    ComplianceDocType.DG_LICENCE,
    ComplianceDocType.MASTER_ADMIN_AGREEMENT,
    ComplianceDocType.OTHER,
  ]),
  vehicleId: z.string().uuid().optional(),
  /** Multi-unit RWC/COI: which combination unit this document belongs to. */
  vehicleUnitId: z.string().uuid().optional(),
  /** Alternative to vehicleUnitId — resolved with vehicleId to the unit row. */
  vehicleUnitRole: z.enum(['POWERED', 'TRAILER_1', 'TRAILER_2', 'TRAILER_3']).optional(),
  driverId: z.string().uuid().optional(),
  originalFilename: z
    .string()
    .trim()
    .min(1, 'Please choose a file with a valid name.')
    .max(255, 'File name is too long.'),
  mimeType: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/webp'], {
    message: 'Unsupported file type. Please use PDF, JPEG, PNG, or WebP.',
  }),
  sizeBytes: z
    .number({ message: 'Please choose a file to upload.' })
    .int()
    .positive('Please choose a file to upload.')
    .max(10 * 1024 * 1024, 'This file is too large. Please choose a file under 10 MB.'),
  expiresAt: z.string().datetime().optional(),
});

export type CreateUploadIntentInput = z.infer<typeof createUploadIntentSchema>;

export const listDocumentsQuerySchema = z.object({
  companyId: z.string().uuid(),
  /** When set, only documents linked to this driver. Drivers are always scoped to self. */
  driverId: z.string().uuid().optional(),
});

export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

export const confirmDocumentSchema = z.object({
  contentHash: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'contentHash must be sha256 hex'),
});

export type ConfirmDocumentInput = z.infer<typeof confirmDocumentSchema>;

export const submitComplianceSchema = z.object({
  companyId: z.string().uuid(),
  caseType: z.enum([
    'SENDER_KYB',
    'SENDER_KYC',
    'CARRIER_KYB',
    'CARRIER_FLEET_RWC',
    'CARRIER_DRIVER_LICENCE',
    'COMPANY_PROFILE_CHANGE',
    'ADMIN_PARTNER_KYB',
  ]),
  documentIds: z.array(z.string().uuid()).min(1).max(50),
});

export type SubmitComplianceInput = z.infer<typeof submitComplianceSchema>;

const complianceCaseTypeEnum = z.enum([
  'SENDER_KYB',
  'SENDER_KYC',
  'CARRIER_KYB',
  'CARRIER_FLEET_RWC',
  'CARRIER_DRIVER_LICENCE',
  'COMPANY_PROFILE_CHANGE',
  'ADMIN_PARTNER_KYB',
]);

export const complianceCaseListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum(['OPEN', 'INFO_REQUESTED', 'ESCALATED', 'APPROVED', 'REJECTED', 'CLOSED'])
    .optional(),
  caseType: complianceCaseTypeEnum.optional(),
  /** Comma-separated or repeated query values — for queue tabs that span types (e.g. Sender). */
  caseTypes: z.preprocess((val) => {
    if (val == null || val === '') return undefined;
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      return val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return val;
  }, z.array(complianceCaseTypeEnum).min(1).max(10).optional()),
  regionCode: z.string().trim().toUpperCase().max(3).optional(),
  search: z.string().trim().max(100).optional(),
});

export type ComplianceCaseListQuery = z.infer<typeof complianceCaseListQuerySchema>;

export const complianceDecisionSchema = z.object({
  note: z.string().trim().max(2000).optional(),
  driverId: z.string().uuid().optional(),
  vehicleId: z.string().uuid().optional(),
  documentId: z.string().uuid().optional(),
});

export type ComplianceDecisionInput = z.infer<typeof complianceDecisionSchema>;

export const abrLookupQuerySchema = z.object({
  abn: z
    .string()
    .trim()
    .transform((value) => value.replace(/\s/g, ''))
    .refine((value) => /^\d{11}$/.test(value), 'ABN must be 11 digits'),
});

export type AbrLookupQuery = z.infer<typeof abrLookupQuerySchema>;

export const manualAbrVerifySchema = z.object({
  abn: z
    .string()
    .trim()
    .transform((value) => value.replace(/\s/g, ''))
    .refine((value) => /^\d{11}$/.test(value), 'ABN must be 11 digits')
    .optional(),
  abnActive: z.boolean(),
  gstRegistered: z.boolean(),
  gstEffectiveFrom: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD date format')
    .nullable()
    .optional(),
  note: z
    .string()
    .trim()
    .min(3, 'Verification note must be at least 3 characters')
    .max(500),
});

export type ManualAbrVerifyInput = z.infer<typeof manualAbrVerifySchema>;

/** Empty / whitespace → undefined so optional phoneField can skip. */
const optionalPhoneInput = z.preprocess((value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
}, phoneField.optional());

export const senderRegisterSchema = z.object({
  email: emailField,
  name: z.string().trim().min(2).max(120),
  phone: optionalPhoneInput,
  alternateEmail: emailField.optional(),
  alternatePhone: optionalPhoneInput,
  acceptedTerms: acceptedTrue,
  /** Local BDE company invite token — invalid/expired → HQ (no referrer). */
  inviteToken: z.string().trim().min(16).max(200).optional(),
});

export type SenderRegisterInput = z.infer<typeof senderRegisterSchema>;

export const senderProfileSchema = z
  .object({
    accountType: z.enum(['BUSINESS', 'INDIVIDUAL']),
    legalName: z.string().trim().min(2).max(200),
    tradingName: z.string().trim().max(200).optional(),
    abn: z
      .string()
      .trim()
      .transform((v) => v.replace(/\s/g, ''))
      .refine((v) => v === '' || /^\d{11}$/.test(v), 'ABN must be 11 digits')
      .optional(),
    acn: z.string().trim().max(20).optional(),
    phone: optionalPhoneInput,
    homeRegionCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/).default('VIC'),
    /** Invoice fields optional so account_type can save without completing invoice. */
    invoiceLegalName: z.string().trim().min(2).max(200).optional(),
    invoiceAddressLine1: z.string().trim().min(3).max(200).optional(),
    invoiceSuburb: z.string().trim().min(2).max(100).optional(),
    invoiceState: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/).optional(),
    invoicePostcode: z.string().trim().regex(/^\d{4}$/).optional(),
    gstRegistered: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    // Require ABN only when the client sends it empty — omit abn on invoice-only
    // patches so an already-saved company ABN is preserved server-side.
    if (
      value.accountType === 'BUSINESS' &&
      value.abn !== undefined &&
      value.abn.length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['abn'],
        message: 'ABN is required for business senders',
      });
    }
    const invoiceProvided =
      value.invoiceLegalName !== undefined ||
      value.invoiceAddressLine1 !== undefined ||
      value.invoiceSuburb !== undefined ||
      value.invoiceState !== undefined ||
      value.invoicePostcode !== undefined;
    if (!invoiceProvided) return;
    const required: Array<{ key: keyof typeof value; message: string }> = [
      { key: 'invoiceLegalName', message: 'Invoice legal name is required' },
      { key: 'invoiceAddressLine1', message: 'Invoice address is required' },
      { key: 'invoiceSuburb', message: 'Invoice suburb is required' },
      { key: 'invoiceState', message: 'Invoice state is required' },
      { key: 'invoicePostcode', message: 'Invoice postcode is required' },
    ];
    for (const field of required) {
      const current = value[field.key];
      if (typeof current !== 'string' || !current.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: [field.key],
          message: field.message,
        });
      }
    }
    if (
      typeof value.invoiceState === 'string' &&
      typeof value.invoicePostcode === 'string' &&
      value.invoiceState.trim() &&
      value.invoicePostcode.trim() &&
      !isValidAuPostcodeForState(value.invoicePostcode, value.invoiceState)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['invoicePostcode'],
        message: `Invalid postcode ${value.invoicePostcode} for state ${value.invoiceState}`,
      });
    }
  });

export type SenderProfileInput = z.infer<typeof senderProfileSchema>;

export const senderSubmitVerificationSchema = z.object({
  documentIds: z.array(z.string().uuid()).min(1).max(20),
});

export type SenderSubmitVerificationInput = z.infer<typeof senderSubmitVerificationSchema>;

export const senderPaymentConfirmSchema = z.object({
  /** Real Stripe PaymentMethod id, or omit in mock mode */
  paymentMethodId: z.string().trim().min(3).max(200).optional(),
});

export type SenderPaymentConfirmInput = z.infer<typeof senderPaymentConfirmSchema>;

export const carrierRegisterSchema = z.object({
  email: emailField,
  name: z.string().trim().min(2).max(120),
  phone: optionalPhoneInput,
  alternateEmail: emailField.optional(),
  alternatePhone: optionalPhoneInput,
  acceptedTerms: acceptedTrue,
  /** Local BDE company invite token — invalid/expired → HQ (no referrer). */
  inviteToken: z.string().trim().min(16).max(200).optional(),
});

export type CarrierRegisterInput = z.infer<typeof carrierRegisterSchema>;

export const ProspectStage = {
  LEAD: 'LEAD',
  CONTACTED: 'CONTACTED',
  INVITED: 'INVITED',
  ONBOARDING: 'ONBOARDING',
  WON: 'WON',
  LOST: 'LOST',
} as const;
export type ProspectStage = (typeof ProspectStage)[keyof typeof ProspectStage];

export const createCompanyInviteSchema = z.object({
  companyType: z.enum(['SENDER', 'CARRIER']),
  email: emailField,
  legalNameHint: z.string().trim().min(2).max(200).optional(),
  prospectId: z.string().uuid().optional(),
});
export type CreateCompanyInviteInput = z.infer<typeof createCompanyInviteSchema>;

export const growthMyCompaniesQuerySchema = z.object({
  type: z.enum(['SENDER', 'CARRIER']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  q: z.string().trim().max(120).optional(),
});
export type GrowthMyCompaniesQuery = z.infer<typeof growthMyCompaniesQuerySchema>;

export const createProspectSchema = z.object({
  companyType: z.enum(['SENDER', 'CARRIER']),
  legalName: z.string().trim().min(2).max(200),
  contactName: z.string().trim().min(1).max(120).optional(),
  email: emailField.optional(),
  phone: phoneField.optional(),
  notes: z.string().trim().max(4000).optional(),
  stage: z
    .enum(['LEAD', 'CONTACTED', 'INVITED', 'ONBOARDING', 'WON', 'LOST'])
    .optional()
    .default('LEAD'),
});
export type CreateProspectInput = z.infer<typeof createProspectSchema>;

export const updateProspectSchema = z.object({
  legalName: z.string().trim().min(2).max(200).optional(),
  contactName: z.string().trim().min(1).max(120).nullable().optional(),
  email: emailField.nullable().optional(),
  phone: phoneField.nullable().optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
  stage: z.enum(['LEAD', 'CONTACTED', 'INVITED', 'ONBOARDING', 'WON', 'LOST']).optional(),
});
export type UpdateProspectInput = z.infer<typeof updateProspectSchema>;

export const prospectListQuerySchema = z.object({
  stage: z.enum(['LEAD', 'CONTACTED', 'INVITED', 'ONBOARDING', 'WON', 'LOST']).optional(),
  companyType: z.enum(['SENDER', 'CARRIER']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  q: z.string().trim().max(120).optional(),
});
export type ProspectListQuery = z.infer<typeof prospectListQuerySchema>;

export const reassignCompanyReferrerSchema = z.object({
  /** Target ACTIVE Local BDE, or null to clear → HQ */
  adminUserId: z.string().uuid().nullable(),
});
export type ReassignCompanyReferrerInput = z.infer<typeof reassignCompanyReferrerSchema>;

export const carrierProfileSchema = z.object({
  legalName: z.string().trim().min(2).max(200),
  tradingName: z.string().trim().max(200).optional(),
  abn: z
    .string()
    .trim()
    .transform((v) => v.replace(/\s/g, ''))
    .refine((v) => /^\d{11}$/.test(v), 'ABN must be 11 digits'),
  acn: z.string().trim().max(20).optional(),
  phone: z.string().trim().min(8).max(32).optional(),
  homeRegionCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/).default('VIC'),
});

export type CarrierProfileInput = z.infer<typeof carrierProfileSchema>;

/** Post-approval self-serve company fields (no Ops). */
export const companyProfileSelfSchema = z
  .object({
    tradingName: z.string().trim().max(200).optional().nullable(),
    phone: z.string().trim().min(8).max(32).optional().nullable(),
    /** Carrier only — ignored for senders. */
    serviceRegionCodes: z
      .array(z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/))
      .min(1)
      .max(8)
      .optional(),
  })
  .refine(
    (v) =>
      v.tradingName !== undefined ||
      v.phone !== undefined ||
      v.serviceRegionCodes !== undefined,
    { message: 'At least one self-serve field is required' },
  );
export type CompanyProfileSelfInput = z.infer<typeof companyProfileSelfSchema>;

/** Post-approval KYB field changes — Ops must approve via COMPANY_PROFILE_CHANGE. */
export const companyProfileChangeRequestSchema = z
  .object({
    legalName: z.string().trim().min(2).max(200).optional(),
    abn: z
      .string()
      .trim()
      .transform((v) => v.replace(/\s/g, ''))
      .refine((v) => /^\d{11}$/.test(v), 'ABN must be 11 digits')
      .optional(),
    acn: z.string().trim().max(20).optional().nullable(),
    homeRegionCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/).optional(),
    invoiceLegalName: z.string().trim().min(2).max(200).optional(),
    invoiceAddressLine1: z.string().trim().min(3).max(200).optional(),
    invoiceSuburb: z.string().trim().min(2).max(100).optional(),
    invoiceState: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/).optional(),
    invoicePostcode: z.string().trim().regex(/^\d{4}$/).optional(),
    gstRegistered: z.boolean().optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .refine(
    (v) =>
      v.legalName != null ||
      v.abn != null ||
      v.acn !== undefined ||
      v.homeRegionCode != null ||
      v.invoiceLegalName != null ||
      v.invoiceAddressLine1 != null ||
      v.invoiceSuburb != null ||
      v.invoiceState != null ||
      v.invoicePostcode != null ||
      v.gstRegistered != null,
    { message: 'At least one Ops-gated field is required' },
  );
export type CompanyProfileChangeRequestInput = z.infer<
  typeof companyProfileChangeRequestSchema
>;

export const carrierSubmitVerificationSchema = z.object({
  documentIds: z.array(z.string().uuid()).min(1).max(20),
});

export type CarrierSubmitVerificationInput = z.infer<typeof carrierSubmitVerificationSchema>;

const vehicleUnitRoleSchema = z.enum(['POWERED', 'TRAILER_1', 'TRAILER_2', 'TRAILER_3']);
const combinationConfigSchema = z.enum(['NONE', 'SEMI', 'BDOUBLE', 'RT_DOUBLE', 'RT_TRIPLE']);

export const TRAILER_BODY_TYPES = [
  'TAUTLINER',
  'PANTECH',
  'DROP_DECK',
  'FLATBED',
  'REEFER',
  'CONTAINER',
] as const;
export type TrailerBodyTypeCode = (typeof TRAILER_BODY_TYPES)[number];
export const trailerBodyTypeSchema = z.enum(TRAILER_BODY_TYPES);

export const carrierVehicleUnitInputSchema = z.object({
  role: vehicleUnitRoleSchema,
  registration: z.string().trim().min(2).max(20),
  label: z.string().trim().min(1).max(120).optional(),
});

export const carrierVehicleSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    /** Powered-unit registration (kept for marketplace display / single-unit). */
    registration: z.string().trim().min(2).max(20),
    vehicleClass: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z0-9_]+$/, 'Code must be alphanumeric with underscores only')
      .transform((v) => v.toUpperCase()),
    /**
     * ROAD_TRAIN: RT_DOUBLE (3 units) or RT_TRIPLE (4).
     * Other classes derive config from vehicleClass when omitted.
     */
    combinationConfig: combinationConfigSchema.optional(),
    /** Trailer body setup (e.g. TAUTLINER, PANTECH, DROP_DECK for SEMI / BDOUBLE). */
    trailerBodyType: trailerBodyTypeSchema.optional().nullable(),
    /** Built-in mezzanine floor (mezz decks) for double-stacked non-crushable pallets. */
    hasMezzanineFloor: z.boolean().optional(),
    /**
     * Per-unit registrations for articulated combinations.
     * When omitted, POWERED is created from `registration` and trailer slots are empty.
     */
    units: z.array(carrierVehicleUnitInputSchema).min(1).max(4).optional(),
    /** Unladen mass (kg) — optional but recommended. */
    tareKg: z.number().int().positive().max(100_000).optional(),
    /** Gross Vehicle Mass (kg) — required from compliance plate. */
    gvmKg: z.number().int().positive().max(200_000),
    /** Gross Combination Mass (kg) — optional; must be ≥ GVM when set. */
    gcmKg: z.number().int().positive().max(300_000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.tareKg != null && value.tareKg >= value.gvmKg) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tareKg'],
        message: 'Tare must be less than GVM',
      });
    }
    if (value.gcmKg != null && value.gcmKg < value.gvmKg) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gcmKg'],
        message: 'GCM must be greater than or equal to GVM',
      });
    }
    if (value.vehicleClass === 'ROAD_TRAIN' && value.combinationConfig === 'NONE') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['combinationConfig'],
        message: 'ROAD_TRAIN requires RT_DOUBLE or RT_TRIPLE',
      });
    }
    if (value.units) {
      const roles = value.units.map((u) => u.role);
      if (new Set(roles).size !== roles.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['units'],
          message: 'Duplicate unit roles are not allowed',
        });
      }
      const powered = value.units.find((u) => u.role === 'POWERED');
      if (powered && powered.registration.toUpperCase() !== value.registration.toUpperCase()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['units'],
          message: 'POWERED unit registration must match vehicle registration',
        });
      }
    }
  });

export type CarrierVehicleInput = z.infer<typeof carrierVehicleSchema>;
export type CarrierVehicleUnitInput = z.infer<typeof carrierVehicleUnitInputSchema>;

/** Carrier disable / retire vehicle or driver — reason shown in ops + audit. */
export const fleetDisableReasonSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  note: z.string().trim().max(2000).optional(),
});
export type FleetDisableReasonInput = z.infer<typeof fleetDisableReasonSchema>;

/** Fleet+ vehicle cost / service profile (progressive disclosure UI). */
export const vehicleCostProfileSchema = z.object({
  fuelType: z.string().trim().min(2).max(40).optional().nullable(),
  serviceIntervalKm: z.number().int().positive().max(500_000).optional().nullable(),
  lastServiceOdometerKm: z.number().int().min(0).max(10_000_000).optional().nullable(),
  maintenanceRatePerKm: z.number().min(0).max(100).optional().nullable(),
  costProfileUnit: z.enum(['PER_KM', 'PER_HR']).optional().nullable(),
  costProfileRate: z.number().min(0).max(10_000).optional().nullable(),
  purchasePriceAud: z.number().min(0).max(10_000_000).optional().nullable(),
  residualValueAud: z.number().min(0).max(10_000_000).optional().nullable(),
  lifecycleMonths: z.number().int().positive().max(600).optional().nullable(),
});
export type VehicleCostProfileInput = z.infer<typeof vehicleCostProfileSchema>;

export const vehicleFuelLogSchema = z.object({
  liters: z.number().positive().max(10_000),
  amountAud: z.number().min(0).max(100_000),
  odometerKm: z.number().int().min(0).max(10_000_000).optional(),
  notes: z.string().trim().max(2000).optional(),
  loggedAt: z.string().datetime().optional(),
});
export type VehicleFuelLogInput = z.infer<typeof vehicleFuelLogSchema>;

export const vehicleCostEntrySchema = z.object({
  kind: z.enum(['FUEL', 'WAGE', 'TOLL', 'MAINTENANCE', 'OTHER']),
  amountAud: z.number().min(0).max(1_000_000),
  tripId: z.string().uuid().optional(),
  notes: z.string().trim().max(2000).optional(),
  loggedAt: z.string().datetime().optional(),
});
export type VehicleCostEntryInput = z.infer<typeof vehicleCostEntrySchema>;

export const vehicleServiceLogSchema = z.object({
  odometerKm: z.number().int().min(0).max(10_000_000),
  notes: z.string().trim().max(2000).optional(),
  clearMaintenance: z.boolean().optional(),
});
export type VehicleServiceLogInput = z.infer<typeof vehicleServiceLogSchema>;

export const fleetPlusUpgradeSchema = z.object({
  tier: z.enum(['STARTER', 'GROWTH', 'ENTERPRISE']),
});
export type FleetPlusUpgradeInput = z.infer<typeof fleetPlusUpgradeSchema>;

export const senderSavedAddressCreateSchema = z.object({
  label: z.string().trim().min(1).max(80),
  role: z.enum(['PICKUP', 'DROPOFF', 'BOTH']).default('BOTH'),
  addressLine: z.string().trim().min(2).max(200),
  suburb: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(10),
  postcode: z.string().trim().regex(/^\d{4}$/, 'Australian postcode must be 4 digits'),
  lat: z.number().min(-90).max(90).optional().nullable(),
  lng: z.number().min(-180).max(180).optional().nullable(),
  defaultContactName: z.string().trim().max(120).optional().nullable(),
  defaultContactPhone: z.string().trim().max(40).optional().nullable(),
  defaultContactEmail: z.string().trim().email().max(160).optional().nullable(),
  isDefaultPickup: z.boolean().optional(),
});
export type SenderSavedAddressCreateInput = z.infer<typeof senderSavedAddressCreateSchema>;

/** Carrier reassigns vehicle/driver on an active assignment (breakdown / continue). */
export const assignmentReassignSchema = z.object({
  vehicleId: z.string().uuid(),
  driverId: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
  note: z.string().trim().max(2000).optional(),
});
export type AssignmentReassignInput = z.infer<typeof assignmentReassignSchema>;

export const TripExceptionKind = {
  DRIVER_UNAVAILABLE: 'DRIVER_UNAVAILABLE',
  VEHICLE_BREAKDOWN: 'VEHICLE_BREAKDOWN',
  ACCIDENT: 'ACCIDENT',
  TRAFFIC: 'TRAFFIC',
  OTHER: 'OTHER',
} as const;
export type TripExceptionKind = (typeof TripExceptionKind)[keyof typeof TripExceptionKind];

/** Driver opens sick-call / breakdown exception on a trip. */
export const tripExceptionOpenSchema = z
  .object({
    tripId: z.string().uuid(),
    kind: z.enum([
      'DRIVER_UNAVAILABLE',
      'VEHICLE_BREAKDOWN',
      'ACCIDENT',
      'TRAFFIC',
      'OTHER',
    ]),
    reasonCode: z.string().trim().min(2).max(80).optional(),
    note: z.string().trim().min(3).max(2000),
    gpsLat: z.number().min(-90).max(90).optional(),
    gpsLng: z.number().min(-180).max(180).optional(),
    photoDocumentId: z.string().uuid().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'VEHICLE_BREAKDOWN' && !value.photoDocumentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Photo evidence is required for vehicle breakdown',
        path: ['photoDocumentId'],
      });
    }
  });
export type TripExceptionOpenInput = z.infer<typeof tripExceptionOpenSchema>;

/** Carrier proposes intra-fleet replacement (sender must approve). */
export const tripExceptionReassignSchema = z.object({
  vehicleId: z.string().uuid(),
  driverId: z.string().uuid(),
  note: z.string().trim().max(2000).optional(),
});
export type TripExceptionReassignInput = z.infer<typeof tripExceptionReassignSchema>;

/** Sender approves or rejects a proposed replacement. */
export const tripExceptionSenderDecisionSchema = z.object({
  note: z.string().trim().max(2000).optional(),
});
export type TripExceptionSenderDecisionInput = z.infer<
  typeof tripExceptionSenderDecisionSchema
>;

/** Carrier: repair & continue (no crew swap). */
export const tripExceptionContinueSchema = z.object({
  note: z.string().trim().min(3).max(2000),
  etaNote: z.string().trim().max(500).optional(),
});
export type TripExceptionContinueInput = z.infer<typeof tripExceptionContinueSchema>;

/** Carrier (or system): escalate to Ops — never silent. */
export const tripExceptionEscalateSchema = z.object({
  note: z.string().trim().min(3).max(2000).optional(),
});
export type TripExceptionEscalateInput = z.infer<typeof tripExceptionEscalateSchema>;

/** Carrier: explicit marketplace release / cancel path (never silent; M10 Stripe stub). */
export const tripExceptionReleaseSchema = z.object({
  note: z.string().trim().min(3).max(2000),
});
export type TripExceptionReleaseInput = z.infer<typeof tripExceptionReleaseSchema>;

export const driverOperatingScopeSchema = z.enum(['LOCAL', 'LINEHAUL', 'BOTH']);
export type DriverOperatingScopeInput = z.infer<typeof driverOperatingScopeSchema>;

export const carrierDriverInviteSchema = z.object({
  email: emailField,
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(8).max(32).optional(),
  licenceNo: z.string().trim().min(3).max(40).optional(),
  operatingScope: driverOperatingScopeSchema.optional(),
});

export type CarrierDriverInviteInput = z.infer<typeof carrierDriverInviteSchema>;

export const carrierDriverScopeUpdateSchema = z.object({
  operatingScope: driverOperatingScopeSchema,
});

export type CarrierDriverScopeUpdateInput = z.infer<typeof carrierDriverScopeUpdateSchema>;

export const carrierDriverInductionUpsertSchema = z.object({
  inductionUrl: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine(
      (val) => {
        try {
          return new URL(val).protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'Site induction link must be a valid https:// URL' },
    ),
  siteLabel: z.string().trim().max(160).optional().nullable(),
  reference: z.string().trim().max(120).optional().nullable(),
  completedAt: z.string().datetime().optional().nullable(),
  expiresAt: z.string().datetime().optional().nullable(),
});

export type CarrierDriverInductionUpsertInput = z.infer<typeof carrierDriverInductionUpsertSchema>;

export const CARRIER_CAPABILITY_CODES = [
  'DG',
  'REEFER',
  'OVERSIZE',
  'TAIL_LIFT',
  'CURTAINSIDER',
  'FLATBED',
  'STEEL',
  'CONTAINERS',
  'LIQUID',
  'HEAVY_MACHINERY',
  'OTHER',
] as const;
export type CarrierCapabilityCode = (typeof CARRIER_CAPABILITY_CODES)[number];

export const carrierCapabilitiesSchema = z.object({
  capabilities: z
    .array(z.enum(CARRIER_CAPABILITY_CODES))
    .default([]),
  serviceRegionCodes: z
    .array(z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/))
    .min(1)
    .max(8),
});

export type CarrierCapabilitiesInput = z.infer<typeof carrierCapabilitiesSchema>;

export const driverScheduleRequestSchema = z.object({
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
  type: z.enum(['ANNUAL_LEAVE', 'MEDICAL_LEAVE', 'ROSTERED_OFF', 'PERSONAL', 'OVERTIME_AVAILABLE']).default('ANNUAL_LEAVE'),
  isAllDay: z.boolean().default(false),
  reason: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(1000).optional(),
  supportingDocumentId: z.string().uuid().optional().nullable(),
});
export type DriverScheduleRequestInput = z.infer<typeof driverScheduleRequestSchema>;

export const driverScheduleDocumentSchema = z.object({
  supportingDocumentId: z.string().uuid(),
});
export type DriverScheduleDocumentInput = z.infer<typeof driverScheduleDocumentSchema>;

export const carrierScheduleCreateSchema = driverScheduleRequestSchema.extend({
  driverId: z.string().uuid(),
});
export type CarrierScheduleCreateInput = z.infer<typeof carrierScheduleCreateSchema>;

export const driverScheduleReviewSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED']),
  rejectionReason: z.string().trim().max(500).optional(),
});
export type DriverScheduleReviewInput = z.infer<typeof driverScheduleReviewSchema>;

export const carrierBidStubSchema = z.object({
  jobId: z.string().uuid().optional(),
  amountAud: z.number().positive().max(1_000_000).optional(),
});

export type CarrierBidStubInput = z.infer<typeof carrierBidStubSchema>;

export const carrierDriverResendSchema = z.object({
  driverId: z.string().uuid(),
});

export type CarrierDriverResendInput = z.infer<typeof carrierDriverResendSchema>;

export const driverAcceptInviteSchema = z.object({
  token: z.string().trim().min(16).max(128),
});

export type DriverAcceptInviteInput = z.infer<typeof driverAcceptInviteSchema>;

const auStateField = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^(NSW|VIC|QLD|SA|WA|TAS|NT|ACT)$/, 'Invalid AU state');

const AU_STATE_POSTCODE_RANGES: Record<string, ReadonlyArray<[number, number]>> = {
  NSW: [
    [1000, 2599],
    [2619, 2899],
    [2921, 2999],
  ],
  ACT: [
    [200, 299],
    [2600, 2618],
    [2900, 2920],
  ],
  VIC: [
    [3000, 3999],
    [8000, 8999],
  ],
  QLD: [
    [4000, 4999],
    [9000, 9999],
  ],
  SA: [[5000, 5999]],
  WA: [
    [6000, 6797],
    [6800, 6999],
  ],
  TAS: [[7000, 7999]],
  NT: [[800, 999]],
};

export function isValidAuPostcode(postcode: string): boolean {
  const trimmed = postcode.trim();
  if (!/^\d{4}$/.test(trimmed)) return false;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(num) || num < 200) return false;
  return Object.values(AU_STATE_POSTCODE_RANGES).some((ranges) =>
    ranges.some(([min, max]) => num >= min && num <= max),
  );
}

export function isValidAuPostcodeForState(postcode: string, state: string): boolean {
  const trimmed = postcode.trim();
  if (!/^\d{4}$/.test(trimmed)) return false;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(num) || num < 200) return false;
  const ranges = AU_STATE_POSTCODE_RANGES[state.trim().toUpperCase()];
  if (!ranges) return isValidAuPostcode(trimmed);
  return ranges.some(([min, max]) => num >= min && num <= max);
}

const auPostcodeField = z
  .string()
  .trim()
  .regex(/^\d{4}$/, 'Postcode must be 4 digits')
  .refine(isValidAuPostcode, 'Enter a valid 4-digit Australian postcode');

export const driverProfileSchema = z
  .object({
    /** Legal / preferred name — stored on User */
    name: personNameField(2, 120),
    /** Personal mobile — stored on User.phone */
    phone: phoneField,
    emergencyContactName: personNameField(2, 120),
    emergencyContactPhone: phoneField,
    addressLine1: z.string().trim().min(3).max(200),
    suburb: z.string().trim().min(2).max(100),
    state: auStateField,
    postcode: auPostcodeField,
    licenceNo: z.string().trim().min(3).max(40),
    licenceClass: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^(C|LR|MR|HR|HC|MC)$/, 'Invalid licence class'),
    licenceExpiry: z
      .string()
      .datetime({ offset: true })
      .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
    nhvrAcknowledged: z.literal(true),
    /** Required DRIVER_LICENCE document id after upload */
    licenceDocumentId: z.string().uuid(),
    /** Optional face / profile photo (SELFIE) — not the licence scan */
    facePhotoDocumentId: z.string().uuid().optional().nullable(),
    /** Optional Basic Fatigue Management (BFM) certificate document id */
    bfmDocumentId: z.string().uuid().optional().nullable(),
    /** Optional Dangerous Goods (DG) driver licence document id */
    dgDocumentId: z.string().uuid().optional().nullable(),
  })
  .superRefine((val, ctx) => {
    if (!isValidAuPostcodeForState(val.postcode, val.state)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['postcode'],
        message: `Invalid postcode ${val.postcode} for state ${val.state}`,
      });
    }
  });

export type DriverProfileInput = z.infer<typeof driverProfileSchema>;

export const driverFuelLogSchema = z.object({
  liters: z.number().positive().max(2000),
  amountAud: z.number().positive().max(20_000),
  odometerKm: z.number().int().positive().max(5_000_000).optional(),
  notes: z.string().trim().max(300).optional(),
});

export type DriverFuelLogInput = z.infer<typeof driverFuelLogSchema>;

export const driverDefectReportSchema = z.object({
  summary: z.string().trim().min(3).max(300),
  severity: z.enum(['ADVISORY', 'UNSAFE']).default('ADVISORY'),
  odometerKm: z.number().int().positive().max(5_000_000).optional(),
});

export type DriverDefectReportInput = z.infer<typeof driverDefectReportSchema>;

const vehicleClassField = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_]+$/, 'Code must be alphanumeric with underscores only')
  .transform((v) => v.toUpperCase());

const jobStopSchema = z
  .object({
    sequence: z.number().int().min(0).max(50),
    stopType: z.enum(['PICKUP', 'DROPOFF', 'WAYPOINT']),
    label: z.string().trim().max(120).optional(),
    addressLine: z
      .string()
      .trim()
      .min(3, 'Enter a full street address (at least 3 characters).')
      .max(200, 'Street address must be 200 characters or fewer.'),
    suburb: z
      .string()
      .trim()
      .min(2, 'Enter a valid suburb name (at least 2 characters).')
      .max(80, 'Suburb name must be 80 characters or fewer.'),
    state: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2,3}$/, 'Select a valid Australian state.'),
    postcode: z.string().trim().regex(/^\d{4}$/, 'Postcode must be 4 digits'),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    receiverName: z.string().trim().min(2).max(120).optional(),
    receiverEmail: z.string().trim().email().optional(),
    /** Optional pickup-site / warehouse / supplier contact (PICKUP stops only). */
    pickupContactName: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z.string().trim().min(2).max(120).optional().nullable(),
    ),
    pickupContactEmail: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z.string().trim().email().optional().nullable(),
    ),
    pickupContactPhone: optionalPhoneInput,
    /** Optional per-stop load (kg): PICKUP = load on, DROPOFF = load off. When omitted, job-level deadWeightKg is used. */
    weightKg: z.number().positive().max(MAX_JOB_DEAD_WEIGHT_KG).optional().nullable(),
    siteInductionUrl: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
        z
          .string()
          .max(1000)
          .refine(
            (val) => {
              try {
                return new URL(val).protocol === 'https:';
              } catch {
                return false;
              }
            },
            { message: 'Site induction link must be a valid https:// URL' },
          )
          .nullable()
          .optional(),
      ),
    siteInductionNotes: z.string().trim().max(500).optional().nullable(),
  })
  .superRefine((stop, ctx) => {
    if (!isValidAuPostcodeForState(stop.postcode, stop.state)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['postcode'],
        message: `Invalid postcode ${stop.postcode} for state ${stop.state}`,
      });
    }
  });

function refineJobStops(
  val: { pricingModel: 'PER_KM' | 'HOURLY'; stops: Array<{ stopType: string }> },
  ctx: z.RefinementCtx,
  options?: { requireHourlyPattern?: boolean; hourlyPattern?: 'A' | 'B' },
) {
  if (val.pricingModel === 'PER_KM' && val.stops.length !== 2) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Per-km jobs require exactly 1 pickup + 1 drop',
      path: ['stops'],
    });
  }
  if (options?.requireHourlyPattern && val.pricingModel === 'HOURLY' && !options.hourlyPattern) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Hourly jobs require Pattern A or B',
      path: ['hourlyPattern'],
    });
  }
  const pickups = val.stops.filter((s) => s.stopType === 'PICKUP').length;
  const drops = val.stops.filter((s) => s.stopType === 'DROPOFF').length;
  if (pickups < 1 || drops < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one PICKUP and one DROPOFF required',
      path: ['stops'],
    });
  }
}

function refineJobStopLoadProfile(
  val: {
    stops: Array<{ sequence?: number; stopType: string; weightKg?: number | null }>;
  },
  ctx: z.RefinementCtx,
) {
  const profile = buildStopLoadProfile(val.stops);
  if (!profile.hasStopWeights) return;
  if (!profile.ok) {
    for (const message of profile.errors) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message,
        path: ['stops'],
      });
    }
  }
}

const jobCargoFieldsSchema = z.object({
  deadWeightKg: z.number().positive().max(MAX_JOB_DEAD_WEIGHT_KG),
  lengthCm: z.number().positive().max(MAX_JOB_LENGTH_CM),
  widthCm: z.number().positive().max(MAX_JOB_WIDTH_CM),
  heightCm: z.number().positive().max(MAX_JOB_HEIGHT_CM),
});

function refineJobCargoChargeable(
  val: {
    deadWeightKg: number;
    lengthCm: number;
    widthCm: number;
    heightCm: number;
  },
  ctx: z.RefinementCtx,
) {
  const chargeable = chargeableWeightKg(val);
  if (chargeable > MAX_JOB_CHARGEABLE_WEIGHT_KG) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Chargeable weight ${chargeable.toFixed(1)} kg exceeds the ${MAX_JOB_CHARGEABLE_WEIGHT_KG} kg (50 t) platform limit. Reduce dead weight or dimensions.`,
      path: ['deadWeightKg'],
    });
  }
}

/** Preview recommend — same cargo caps as job create (no BDOUBLE for over-limit input). */
export const jobRecommendSchema = jobCargoFieldsSchema
  .extend({
    /** When set (stop load profile peak), class recommend uses max(peak, volumetric). */
    peakOnboardKg: z.number().positive().max(MAX_JOB_DEAD_WEIGHT_KG).optional(),
    /** Optional load types (e.g. REEFER, CONTAINERS, OVERSIZE) so incapable classes are excluded. */
    loadTypes: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  })
  .superRefine(refineJobCargoChargeable);

export type JobRecommendInput = z.infer<typeof jobRecommendSchema>;

export const CLOX_LOAD_TYPE_CODES = [
  'GENERAL',
  'DG',
  'LIQUID',
  'OVERSIZE',
  'STEEL',
  'REEFER',
  'HEAVY_MACHINERY',
  'VEHICLES_PLANT',
  'CONTAINERS',
  'TIMBER',
  'HIGH_VALUE',
  'WASTE',
] as const;
export type CloxLoadTypeCode = (typeof CLOX_LOAD_TYPE_CODES)[number];

/** Sub-menu codes: PARENT:SUBTYPE (catalog may grow without API enum churn). */
const LOAD_TYPE_SUBTYPE_RE = /^[A-Z][A-Z0-9_]*:[A-Z][A-Z0-9_]*$/;

function refineJobLoadTypes(
  val: { loadTypes: string[]; loadTypeSubtypes?: string[] },
  ctx: z.RefinementCtx,
) {
  const nonDg = val.loadTypes.filter((c) => c !== 'DG');
  if (nonDg.length > 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Select at most one non-DG load type (DG may be combined with it)',
      path: ['loadTypes'],
    });
  }
  const parents = new Set(val.loadTypes);
  for (let i = 0; i < (val.loadTypeSubtypes?.length ?? 0); i++) {
    const code = val.loadTypeSubtypes![i]!;
    if (!LOAD_TYPE_SUBTYPE_RE.test(code)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid load type subtype: ${code}`,
        path: ['loadTypeSubtypes', i],
      });
      continue;
    }
    const parent = code.split(':')[0]!;
    if (!parents.has(parent)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Subtype ${code} requires parent ${parent} to be selected`,
        path: ['loadTypeSubtypes', i],
      });
    }
  }
}

export const jobCreateSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    poReference: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
        z.string().trim().max(80).optional().nullable(),
      )
      .optional(),
    pricingModel: z.enum(['PER_KM', 'HOURLY']),
    hourlyPattern: z.enum(['A', 'B']).optional(),
    pickupAt: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}T/)),
    dropoffWindowStart: z
      .string()
      .trim()
      .regex(/^\d{2}:\d{2}$/, 'Use HH:mm format')
      .optional()
      .nullable(),
    dropoffWindowEnd: z
      .string()
      .trim()
      .regex(/^\d{2}:\d{2}$/, 'Use HH:mm format')
      .optional()
      .nullable(),
    receiverName: z.string().trim().min(2).max(120),
    receiverEmail: z.string().trim().email(),
    receiverPhone: optionalPhoneInput,
    receiverAltEmail: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().trim().email().optional().nullable(),
    ),
    receiverAltPhone: optionalPhoneInput,
    deadWeightKg: z.number().positive().max(MAX_JOB_DEAD_WEIGHT_KG),
    lengthCm: z.number().positive().max(MAX_JOB_LENGTH_CM),
    widthCm: z.number().positive().max(MAX_JOB_WIDTH_CM),
    heightCm: z.number().positive().max(MAX_JOB_HEIGHT_CM),
    /** Sender-entered route distance (required for PER_KM; optional for HOURLY, derived from stops when omitted). */
    distanceKm: z.number().positive().max(20_000).optional(),
    loadTypes: z
      .array(z.enum(CLOX_LOAD_TYPE_CODES))
      .min(1)
      .max(2)
      .default(['GENERAL']),
    /** Optional sub-menu picks under selected parents (e.g. GENERAL:CARTONS). */
    loadTypeSubtypes: z.array(z.string().trim().min(3).max(64)).max(64).optional(),
    /** Required when loadTypes includes DG (dangerous goods manifest / SDS document). */
    dgDocumentId: z.string().uuid().optional().nullable(),
    /** Optional override; otherwise recommended from chargeable weight */
    minVehicleClass: vehicleClassField.optional(),
    siteManeuverability: z.enum([
      'TIGHT_STREET',
      'STANDARD_INDUSTRIAL',
      'WIDE_YARD',
      'EASY',
      'MODERATE',
      'TIGHT',
    ]),
    siteFacility: z.enum([
      'RAISED_DOCK',
      'GROUND_LEVEL',
      'FORKLIFT_REQUIRED',
      'DOCK',
      'GROUND',
      'FORKLIFT',
      'CRANE',
      'OTHER',
    ]),
    requiresSiteInduction: z.boolean().optional(),
    siteInductionUrl: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
        z
          .string()
          .max(1000)
          .refine(
            (val) => {
              try {
                const parsed = new URL(val);
                return parsed.protocol === 'https:';
              } catch {
                return false;
              }
            },
            { message: 'Site induction link must be a valid https:// URL' },
          )
          .nullable()
          .optional(),
      ),
    siteInductionNotes: z.string().trim().max(500).optional().nullable(),
    siteInductionMode: z.enum(['REQUIRED_AFTER_AWARD', 'SHORTLIST_FIRST']).optional(),
    siteInductionDeadlineHours: z.preprocess(
      (v) => (v === '' || v === null || (typeof v === 'number' && Number.isNaN(v)) ? undefined : v),
      z.coerce.number().int().min(1).max(168).optional(),
    ),
    siteDisclaimerAccepted: z.literal(true),
    stops: z.array(jobStopSchema).min(2).max(50),
    /** Wave 2.4 — return-leg / backhaul (optional; default false). */
    isBackhaul: z.boolean().optional(),
    /** Required trailer body type for SEMI / BDOUBLE jobs (hard bid gate). */
    requiredTrailerBodyType: trailerBodyTypeSchema.optional().nullable(),
    /** Require mezzanine floor (mezz decks) trailer; adds configurable rate-floor loading. */
    requiresMezzanineFloor: z.boolean().optional(),
    /** Wave 2.3 — specialised body override (otherwise inferred from load types / class). */
    bodyCode: z
      .enum(['DRY', 'TAILLIFT', 'REEFER', 'TIPPER', 'CRANE', 'TANKER', 'DG', 'LIVESTOCK', 'MEZZANINE'])
      .optional()
      .nullable(),
  })
  .superRefine((val, ctx) => {
    if (
      val.pricingModel === 'PER_KM' &&
      (val.distanceKm === undefined || !Number.isFinite(val.distanceKm) || val.distanceKm <= 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Per-km jobs require a positive distance (km)',
        path: ['distanceKm'],
      });
    }
    refineJobLoadTypes(val, ctx);
    refineJobStops(val, ctx, {
      requireHourlyPattern: true,
      hourlyPattern: val.hourlyPattern,
    });
    refineJobStopLoadProfile(val, ctx);
    refineJobCargoChargeable(val, ctx);
  });

export type JobCreateInput = z.infer<typeof jobCreateSchema>;

/** Receiver-only patch after payment lock (before AT_DROPOFF). */
export const jobReceiverUpdateSchema = z.object({
  receiverName: z.string().trim().min(2).max(120),
  receiverEmail: z.string().trim().email(),
  receiverPhone: optionalPhoneInput,
  receiverAltEmail: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().email().optional().nullable(),
  ),
  receiverAltPhone: optionalPhoneInput,
  stops: z
    .array(
      z.object({
        id: z.string().uuid(),
        receiverName: z.string().trim().min(2).max(120).optional().nullable(),
        receiverEmail: z.string().trim().email().optional().nullable(),
        pickupContactName: z.preprocess(
          (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
          z.string().trim().min(2).max(120).optional().nullable(),
        ),
        pickupContactEmail: z.preprocess(
          (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
          z.string().trim().email().optional().nullable(),
        ),
        pickupContactPhone: optionalPhoneInput,
      }),
    )
    .max(50)
    .optional(),
});

export type JobReceiverUpdateInput = z.infer<typeof jobReceiverUpdateSchema>;

export const adminJobListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  q: z.string().trim().max(120).optional(),
  status: z
    .enum([
      'DRAFT',
      'PUBLISHED',
      'BIDDING',
      'ASSIGNED',
      'IN_TRANSIT',
      'COMPLETED',
      'CANCELLED',
      'EXPIRED',
    ])
    .optional(),
});

export type AdminJobListQuery = z.infer<typeof adminJobListQuerySchema>;

/** Preview suggested distance/duration from pickup + drop (Valhalla with mock fallback). */
export const jobRouteEstimateSchema = z
  .object({
    pricingModel: z.enum(['PER_KM', 'HOURLY']),
    stops: z.array(jobStopSchema).min(2).max(50),
    /** Optional class for class-based estimate preview (defaults to lowest-rank active class). */
    vehicleClass: vehicleClassField.optional(),
    /** Optional Dangerous Goods flag so Valhalla routes avoid DG-restricted tunnels and floor applies DG loading. */
    requiresDg: z.boolean().optional(),
    /** Optional pickup timestamp (ISO) so preview applies after-hours / weekend labour loading. */
    pickupAt: z.string().max(40).optional().nullable(),
    /** Optional body code (e.g. REEFER, TAUTLINER, FLATBED) for rate-floor parity with createJob. */
    bodyCode: z.string().max(40).optional().nullable(),
    requiresReefer: z.boolean().optional(),
    requiresMezzanineFloor: z.boolean().optional(),
    isBackhaul: z.boolean().optional(),
    /** Optional estimated loading/unloading durations (minutes) factored into HOURLY billable hours. */
    loadingMinutes: z.number().int().min(0).max(480).optional(),
    unloadingMinutes: z.number().int().min(0).max(480).optional(),
  })
  .superRefine((val, ctx) => {
    refineJobStops(val, ctx);
  });

export type JobRouteEstimateInput = z.infer<typeof jobRouteEstimateSchema>;
export type JobRouteSource = 'valhalla' | 'mock';

/** Preview sender-facing hard rate floor (Wave 1 + W2 modifiers). */
export const rateFloorPreviewSchema = z.object({
  vehicleClassCode: vehicleClassField,
  pricingModel: z.enum(['PER_KM', 'HOURLY']),
  distanceKm: z.number().min(0).max(20_000).optional().nullable(),
  billableHours: z.number().min(0).max(500).optional().nullable(),
  /** ISO pickup/start time for labour period (Wave 2.2). */
  at: z
    .string()
    .datetime({ offset: true })
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}T/))
    .optional()
    .nullable(),
  pickupState: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/).optional().nullable(),
  bodyCode: z
    .enum(['DRY', 'TAILLIFT', 'REEFER', 'TIPPER', 'CRANE', 'TANKER', 'DG', 'LIVESTOCK', 'MEZZANINE'])
    .optional()
    .nullable(),
  requiresReefer: z.boolean().optional().nullable(),
  requiresDg: z.boolean().optional().nullable(),
  requiresMezzanineFloor: z.boolean().optional().nullable(),
  backhaul: z.boolean().optional().nullable(),
});

export type RateFloorPreviewInput = z.infer<typeof rateFloorPreviewSchema>;

export const rateFloorDraftCreateSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
});

export type RateFloorDraftCreateInput = z.infer<typeof rateFloorDraftCreateSchema>;

export const rateFloorLinePatchSchema = z.object({
  hourlyFloorCents: z.number().int().positive().max(10_000_000).optional(),
  kmFloorCents: z.number().int().positive().max(1_000_000).optional(),
  variableKmCents: z.number().int().min(0).max(1_000_000).optional(),
  litresPerKm: z.number().min(0).max(5).optional(),
  basis: z.enum(['V', 'W', 'D']).optional(),
});

export type RateFloorLinePatchInput = z.infer<typeof rateFloorLinePatchSchema>;

export const rateFloorBodyPatchSchema = z.object({
  loadingPct: z.number().min(0).max(200).optional(),
  minHours: z.number().min(0).max(24).nullable().optional(),
});

export type RateFloorBodyPatchInput = z.infer<typeof rateFloorBodyPatchSchema>;

export const rateFloorChecksQuerySchema = z.object({
  jobId: z.string().uuid().optional(),
  result: z.enum(['PASS', 'REJECT', 'OVERRIDE']).optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export type RateFloorChecksQuery = z.infer<typeof rateFloorChecksQuerySchema>;

export const fuelIndexCreateSchema = z.object({
  weekStart: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'weekStart must be YYYY-MM-DD')
    .optional(),
  dieselCpl: z.number().min(50).max(500),
  note: z.string().trim().max(500).optional(),
  confirm: z.boolean().optional(),
});

export type FuelIndexCreateInput = z.infer<typeof fuelIndexCreateSchema>;

export const rateFloorOverrideCreateSchema = z.object({
  jobId: z.string().uuid(),
  reason: z.string().trim().min(8).max(500),
  expiresAt: z
    .string()
    .datetime({ offset: true })
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}T/)),
  floorExGstCentsOverride: z.number().int().min(0).max(50_000_000),
});

export type RateFloorOverrideCreateInput = z.infer<typeof rateFloorOverrideCreateSchema>;

export const publicHolidayUpsertSchema = z.object({
  state: z.string().trim().toUpperCase().min(2).max(10),
  holidayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  name: z.string().trim().min(2).max(120),
});

export type PublicHolidayUpsertInput = z.infer<typeof publicHolidayUpsertSchema>;

export const proposalSubmitSchema = z.object({
  jobId: z.string().uuid(),
  vehicleId: z.string().uuid(),
  driverId: z.string().uuid(),
  /**
   * Carrier take-home (net) inc GST in cents.
   * Server converts to settlement gross via resolved carrier % before floor checks / persist.
   */
  amountIncGstCents: z.number().int().positive().max(50_000_000),
  etaMinutes: z.number().int().positive().max(10_000),
  dgDocumentId: z.string().uuid().optional().nullable(),
  /** Carrier declaration that the nominated driver completed the job's third-party site induction. */
  driverInducted: z.boolean().optional(),
  inductionReference: z.string().trim().max(120).optional().nullable(),
});

export type ProposalSubmitInput = z.infer<typeof proposalSubmitSchema>;

const optionalHttpsInductionUrl = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
  z
    .string()
    .max(1000)
    .refine(
      (val) => {
        try {
          return new URL(val).protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'Site induction link must be a valid https:// URL' },
    )
    .nullable()
    .optional(),
);

export const jobSiteInductionUpdateSchema = z.object({
  siteInductionUrl: optionalHttpsInductionUrl,
  siteInductionNotes: z.string().trim().max(500).optional().nullable(),
  stopInductions: z
    .array(
      z.object({
        stopId: z.string().uuid(),
        siteInductionUrl: optionalHttpsInductionUrl,
        siteInductionNotes: z.string().trim().max(500).optional().nullable(),
      }),
    )
    .max(50)
    .optional(),
});

export type JobSiteInductionUpdateInput = z.infer<typeof jobSiteInductionUpdateSchema>;

export const tripInductionConfirmSchema = z.object({
  jobStopId: z.string().uuid().optional().nullable(),
  inductionReference: z.string().trim().max(120).optional().nullable(),
  expiresAt: z.string().datetime().optional().nullable(),
});

export type TripInductionConfirmInput = z.infer<typeof tripInductionConfirmSchema>;

export const tripSafetyCheckItemIdSchema = z.enum(TRIP_SAFETY_CHECK_ITEM_IDS);

export const tripSafetyCheckSchema = z
  .object({
    passed: z.boolean(),
    notes: z.string().trim().max(500).optional(),
    /** Client must be online — offline start/check rejected */
    online: z.literal(true),
    /**
     * Required when passed=true — every NHVR Gate A item must be checked.
     * Docs: UI-UX DRV-MOB-03 + technical-operational-specification pre-trip checklist.
     */
    checkedItemIds: z.array(tripSafetyCheckItemIdSchema).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.passed) return;
    if (!hasAllTripSafetyCheckItems(val.checkedItemIds)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['checkedItemIds'],
        message:
          'All pre-trip safety checklist items must be confirmed before passing Gate A',
      });
    }
  });

export type TripSafetyCheckInput = z.infer<typeof tripSafetyCheckSchema>;

export const tripMassCheckSchema = z.object({
  actualMassKg: z.number().positive().max(100_000),
  online: z.literal(true),
});

export type TripMassCheckInput = z.infer<typeof tripMassCheckSchema>;

export const tripStartSchema = z.object({
  online: z.literal(true),
  /** Manual start odometer (km) — required for run sheet / odo vs GPS check. */
  odometerStartKm: z.number().positive().max(9_999_999),
});

export type TripStartInput = z.infer<typeof tripStartSchema>;

export const tripBreakSchema = z.object({
  onBreak: z.boolean(),
});

export type TripBreakInput = z.infer<typeof tripBreakSchema>;

export const tripLocationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  recordedAt: z.string().datetime({ offset: true }).optional(),
});

export type TripLocationInput = z.infer<typeof tripLocationSchema>;

/** M10 — optional stopId; defaults to next unfinished DROPOFF */
export const tripNotifyApproachingSchema = z.object({
  jobStopId: z.string().uuid().optional(),
});

export type TripNotifyApproachingInput = z.infer<typeof tripNotifyApproachingSchema>;

export const tripPodSignatureSchema = z.object({
  jobStopId: z.string().uuid(),
  signerName: z.string().trim().min(2).max(120),
  /// data:image/png;base64,... or raw base64 PNG
  signatureDataUrl: z.string().min(32).max(2_000_000),
  receiverPresentAttested: z.boolean(),
});

export type TripPodSignatureInput = z.infer<typeof tripPodSignatureSchema>;

export const tripPodPhotoSchema = z.object({
  jobStopId: z.string().uuid(),
  /// data:image/jpeg|png;base64,... (clients should compress; API allows up to ~8MB chars)
  photoDataUrl: z.string().min(32).max(8_000_000),
});

export type TripPodPhotoInput = z.infer<typeof tripPodPhotoSchema>;

export const tripPodFinalizeSchema = z.object({
  jobStopId: z.string().uuid(),
  /**
   * Manual end odometer (km) — required when this is the last dropoff to finalize
   * (run sheet + >10% GPS variance flag).
   */
  odometerEndKm: z.number().positive().max(9_999_999).optional(),
});

export type TripPodFinalizeInput = z.infer<typeof tripPodFinalizeSchema>;

export const platformSettingsPatchSchema = z.object({
  enableStateMasterTier: z.boolean().optional(),
  rescueDiscountPercent: z.number().int().min(0).max(50).optional(),
  rescueCarrierBonusPercent: z.number().int().min(0).max(30).optional(),
  rescueMinPlatformPercent: z.number().int().min(0).max(20).optional(),
  marketplaceRelistSlaMs: z.number().int().min(60_000).max(3_600_000).optional(),
  driverUnavailableScoreDelta: z.number().int().min(0).max(50).optional(),
  carrierMarketplaceReleaseScoreDelta: z.number().int().min(0).max(50).optional(),
  carrierClearingDays: z.number().int().min(0).max(90).optional(),
  gstPercent: z.number().min(0).max(100).optional(),
  perKmRateCents: z.number().int().min(1).max(100_000).optional(),
  perKmMinBaseCents: z.number().int().min(0).max(1_000_000).optional(),
  hourlyRateCents: z.number().int().min(1).max(1_000_000).optional(),
  hourlyMinFloorHours: z.number().min(0.5).max(24).optional(),
  hourlyMinBaseCents: z.number().int().min(0).max(5_000_000).optional(),
  settlementCycleCadenceDays: z.number().int().min(1).max(90).optional(),
  settlementCutoffHour: z.number().int().min(0).max(23).optional(),
  senderPlatformFeePercent: z.number().int().min(0).max(30).optional(),
  senderPlatformFeeMode: z.enum(['EXCLUSIVE', 'INCLUSIVE']).optional(),
  minPlatformPercent: z.number().int().min(1).max(50).optional(),
  freeWaitPickupMinutes: z.number().int().min(1).max(240).optional(),
  freeWaitDropMinutes: z.number().int().min(1).max(240).optional(),
  waitingCentsPerMinuteIncGst: z.number().int().min(0).max(50_000).optional(),
  cloxLegalName: z.string().trim().min(2).max(200).optional(),
  cloxAbn: z.string().trim().min(11).max(20).optional(),
  cloxGstRegistered: z.boolean().optional(),
  cloxAddress: z.string().trim().max(300).nullable().optional(),
  cloxInvoiceEmail: z.string().trim().email().max(200).nullable().optional(),
  cloxPaymentTermsUrl: z.string().trim().url().max(300).nullable().optional(),
  cloxGoverningState: z.string().trim().min(2).max(60).optional(),
  surchargesIncludedInSplit: z.boolean().optional(),
  serrExportEnabled: z.boolean().optional(),
});

export type PlatformSettingsPatchInput = z.infer<typeof platformSettingsPatchSchema>;

export const vehicleClassCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_]+$/, 'Code must be alphanumeric with underscores only')
  .transform((v) => v.toUpperCase());

const vehicleClassRateFieldsSchema = z.object({
  perKmRateCents: z.number().int().positive().max(100_000).optional().nullable(),
  hourlyRateCents: z.number().int().positive().max(1_000_000).optional().nullable(),
  perKmMinBaseCents: z.number().int().positive().max(10_000_000).optional().nullable(),
  hourlyMinBaseCents: z.number().int().positive().max(10_000_000).optional().nullable(),
  perKmGuidanceMinCents: z.number().int().positive().max(100_000).optional().nullable(),
  perKmGuidanceMaxCents: z.number().int().positive().max(100_000).optional().nullable(),
  hourlyGuidanceMinCents: z.number().int().positive().max(1_000_000).optional().nullable(),
  hourlyGuidanceMaxCents: z.number().int().positive().max(1_000_000).optional().nullable(),
  freeWaitPickupMinutes: z.number().int().min(1).max(240).optional().nullable(),
  freeWaitDropMinutes: z.number().int().min(1).max(240).optional().nullable(),
  waitingCentsPerMinuteIncGst: z.number().int().min(0).max(50_000).optional().nullable(),
});

export const vehicleClassCreateSchema = z
  .object({
    code: vehicleClassCodeSchema,
    name: z.string().trim().min(1).max(64),
    rank: z.number().int().min(1).max(999),
    maxChargeableWeightKg: z.number().positive().max(200_000),
    maxLengthCm: z.number().positive().max(10_000),
    maxWidthCm: z.number().positive().max(1_000),
    maxHeightCm: z.number().positive().max(1_000),
    minLicenceClass: z.string().trim().min(1).max(10),
    suggestedGvmKg: z.number().int().positive().max(200_000),
    suggestedTareKg: z.number().int().positive().max(200_000),
    isActive: z.boolean().default(true),
  })
  .merge(vehicleClassRateFieldsSchema);

export const vehicleClassUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    rank: z.number().int().min(1).max(999).optional(),
    maxChargeableWeightKg: z.number().positive().max(200_000).optional(),
    maxLengthCm: z.number().positive().max(10_000).optional(),
    maxWidthCm: z.number().positive().max(1_000).optional(),
    maxHeightCm: z.number().positive().max(1_000).optional(),
    minLicenceClass: z.string().trim().min(1).max(10).optional(),
    suggestedGvmKg: z.number().int().positive().max(200_000).optional(),
    suggestedTareKg: z.number().int().positive().max(200_000).optional(),
    isActive: z.boolean().optional(),
  })
  .merge(vehicleClassRateFieldsSchema.partial());

export type VehicleClassCreateInput = z.infer<typeof vehicleClassCreateSchema>;
export type VehicleClassUpdateInput = z.infer<typeof vehicleClassUpdateSchema>;

export type VehicleClassDto = {
  id: string;
  code: string;
  name: string;
  rank: number;
  maxChargeableWeightKg: number;
  maxLengthCm: number;
  maxWidthCm: number;
  maxHeightCm: number;
  minLicenceClass: string;
  suggestedGvmKg: number;
  suggestedTareKg: number;
  isActive: boolean;
  perKmRateCents: number | null;
  hourlyRateCents: number | null;
  perKmMinBaseCents: number | null;
  hourlyMinBaseCents: number | null;
  perKmGuidanceMinCents: number | null;
  perKmGuidanceMaxCents: number | null;
  hourlyGuidanceMinCents: number | null;
  hourlyGuidanceMaxCents: number | null;
  freeWaitPickupMinutes?: number | null;
  freeWaitDropMinutes?: number | null;
  waitingCentsPerMinuteIncGst?: number | null;
  createdAt: string;
  updatedAt: string;
};

const adminPoolPercentsSchema = z
  .object({
    superPercent: z.number().int().min(0).max(30),
    statePercent: z.number().int().min(0).max(30),
    localPercent: z.number().int().min(0).max(30),
  })
  .refine((v) => v.superPercent + v.statePercent + v.localPercent === 30, {
    message: 'superPercent + statePercent + localPercent must equal 30',
  });

export const revenueSplitDraftSchema = z
  .object({
    carrierPercent: z.number().int().min(1).max(99).optional().default(70),
    /** Gross admin legs (legacy UI) — optional if clox* pool legs provided */
    superPercent: z.number().int().min(0).max(100).optional(),
    statePercent: z.number().int().min(0).max(100).optional(),
    localPercent: z.number().int().min(0).max(100).optional(),
    cloxSuperPercent: z.number().int().min(0).max(100).optional(),
    cloxStatePercent: z.number().int().min(0).max(100).optional(),
    cloxLocalPercent: z.number().int().min(0).max(100).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .superRefine((v, ctx) => {
    const hasPool =
      v.cloxSuperPercent != null && v.cloxStatePercent != null && v.cloxLocalPercent != null;
    const hasGross = v.superPercent != null && v.statePercent != null && v.localPercent != null;
    if (!hasPool && !hasGross) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide CLOX pool percents or gross super/state/local percents',
      });
      return;
    }
    if (hasPool && v.cloxSuperPercent! + v.cloxStatePercent! + v.cloxLocalPercent! !== 100) {
      ctx.addIssue({
        code: 'custom',
        message: 'cloxSuperPercent + cloxStatePercent + cloxLocalPercent must equal 100',
      });
    }
    if (
      hasGross &&
      (v.carrierPercent ?? 70) + v.superPercent! + v.statePercent! + v.localPercent! !== 100
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'carrierPercent + superPercent + statePercent + localPercent must equal 100',
      });
    }
  });
export type RevenueSplitDraftInput = z.infer<typeof revenueSplitDraftSchema>;

export const revenueSplitPublishSchema = z
  .object({
    draftId: z.string().uuid().optional(),
    carrierPercent: z.number().int().min(1).max(99).optional(),
    superPercent: z.number().int().min(0).max(100).optional(),
    statePercent: z.number().int().min(0).max(100).optional(),
    localPercent: z.number().int().min(0).max(100).optional(),
    cloxSuperPercent: z.number().int().min(0).max(100).optional(),
    cloxStatePercent: z.number().int().min(0).max(100).optional(),
    cloxLocalPercent: z.number().int().min(0).max(100).optional(),
    notes: z.string().trim().max(500).optional(),
    effectiveFrom: z.string().datetime().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.draftId) return;
    const hasPool =
      value.cloxSuperPercent != null &&
      value.cloxStatePercent != null &&
      value.cloxLocalPercent != null;
    const hasGross =
      value.superPercent != null && value.statePercent != null && value.localPercent != null;
    if (!hasPool && !hasGross) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide draftId, CLOX pool percents, or gross super/state/local percents',
      });
      return;
    }
    if (
      hasPool &&
      value.cloxSuperPercent! + value.cloxStatePercent! + value.cloxLocalPercent! !== 100
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'cloxSuperPercent + cloxStatePercent + cloxLocalPercent must equal 100',
      });
    }
    if (hasGross) {
      const carrier = value.carrierPercent ?? 70;
      if (carrier + value.superPercent! + value.statePercent! + value.localPercent! !== 100) {
        ctx.addIssue({
          code: 'custom',
          message: 'carrierPercent + superPercent + statePercent + localPercent must equal 100',
        });
      }
    }
  });
export type RevenueSplitPublishInput = z.infer<typeof revenueSplitPublishSchema>;

export const revenueSplitOverridePublishSchema = z.object({
  scopeType: z.enum(['REGION', 'TERRITORY']),
  scopeId: z.string().uuid(),
  superPercent: z.number().int().min(0).max(100),
  statePercent: z.number().int().min(0).max(100),
  localPercent: z.number().int().min(0).max(100),
  notes: z.string().trim().max(500).optional(),
  effectiveFrom: z.string().datetime().optional(),
});
export type RevenueSplitOverridePublishInput = z.infer<
  typeof revenueSplitOverridePublishSchema
>;

export const revenueSplitAdminPackagePublishSchema = z
  .object({
    adminUserId: z.string().uuid(),
    /** Preferred: % of CLOX pool (sum 100). Legacy absolute % of gross also accepted and normalized. */
    superPercent: z.number().int().min(0).max(100),
    statePercent: z.number().int().min(0).max(100),
    localPercent: z.number().int().min(0).max(100),
    notes: z.string().trim().max(500).optional(),
    effectiveFrom: z.string().datetime().optional(),
  })
  .superRefine((v, ctx) => {
    const sum = v.superPercent + v.statePercent + v.localPercent;
    if (sum !== 100 && sum !== 30) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Admin package shares must sum to 100 (% of CLOX pool) or legacy 30 (% of gross at 70/30)',
      });
    }
  });
export type RevenueSplitAdminPackagePublishInput = z.infer<
  typeof revenueSplitAdminPackagePublishSchema
>;

export const revenueSplitAdminPackagesQuerySchema = z.object({
  adminUserId: z.string().uuid().optional(),
});
export type RevenueSplitAdminPackagesQuery = z.infer<
  typeof revenueSplitAdminPackagesQuerySchema
>;

export const revenueSplitPreviewQuerySchema = z.object({
  grossIncGstCents: z.coerce.number().int().min(0).max(100_000_000),
  regionId: z.string().uuid().optional(),
  territoryId: z.string().uuid().optional(),
  senderCompanyId: z.string().uuid().optional(),
  carrierCompanyId: z.string().uuid().optional(),
  /** When set, treat grossIncGstCents as base and apply sender fee first. */
  applySenderFee: z.coerce.boolean().optional(),
});
export type RevenueSplitPreviewQuery = z.infer<typeof revenueSplitPreviewQuerySchema>;

export const companyRevenueUpliftPublishSchema = z.object({
  companyId: z.string().uuid(),
  /** Cap is enforced against national + min CLOX pool in RevenueSplitService. */
  bonusPercent: z.number().int().min(0).max(99),
  notes: z.string().trim().max(500).optional(),
  effectiveFrom: z.string().datetime().optional(),
});
export type CompanyRevenueUpliftPublishInput = z.infer<typeof companyRevenueUpliftPublishSchema>;

export const companySenderFeeOverridePublishSchema = z
  .object({
    companyId: z.string().uuid(),
    feePercent: z.number().int().min(0).max(30).optional(),
    /** Clear override and inherit Platform Settings fee again. */
    inheritNational: z.boolean().optional(),
    notes: z.string().trim().max(500).optional(),
    effectiveFrom: z.string().datetime().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.inheritNational) return;
    if (val.feePercent == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'feePercent is required unless inheritNational is true',
        path: ['feePercent'],
      });
    }
  });
export type CompanySenderFeeOverridePublishInput = z.infer<
  typeof companySenderFeeOverridePublishSchema
>;

export const partnerPerformanceQuerySchema = z.object({
  role: z.enum([AdminRole.STATE_MASTER, AdminRole.LOCAL_BDE]).optional(),
  status: z
    .enum([
      'INVITED',
      'PENDING_DOCS',
      'PENDING_REVIEW',
      'ACTIVE',
      'SUSPENDED',
      'REJECTED',
    ])
    .optional(),
  regionId: z.string().uuid().optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type PartnerPerformanceQuery = z.infer<typeof partnerPerformanceQuerySchema>;

export const notificationTypeSchema = z.enum([
  'JOB_PUBLISHED',
  'TRIP_AT_PICKUP',
  'TRIP_STARTED',
  'TRIP_BREAK',
  'TRIP_EXCEPTION',
  'TRIP_AT_DROPOFF',
  'POD_FINALIZED',
  'TRIP_COMPLETED',
  'DISPUTE',
  'COMPLIANCE_APPROVED',
  'COMPLIANCE_INFO_REQUESTED',
  'BID_RECEIVED',
  'BID_ACCEPTED',
  'PAYMENT_SETUP_REQUIRED',
  'PAYOUT_SETUP_REQUIRED',
  'COMPLIANCE_CASE_OPENED',

  'COMPLIANCE_CASE_RESUBMITTED',
  'ADMIN_PARTNER_KYB_SUBMITTED',
  'COMPLIANCE_ESCALATED',
  'TRIP_EXCEPTION_ESCALATED',
  'FLEET_RWC_REVIEW_OPENED',
  'DRIVER_LICENCE_REVIEW_OPENED',
  'FUEL_INDEX_STALE',
  'TRIP_ASSIGNED',
  'TRIP_REASSIGNED',
  'TRIP_APPROACHING',
  'TRIP_REMINDER',
  'DETENTION_STARTED',
  'SURCHARGE_ACTION_REQUIRED',
  'SCHEDULE_REQUESTED',
  'SCHEDULE_APPROVED',
  'SCHEDULE_REJECTED',
  'DOCUMENT_EXPIRING',
]);
export type NotificationTypeDto = z.infer<typeof notificationTypeSchema>;

export const pushPlatformSchema = z.enum(['ANDROID', 'IOS', 'WEB']);
export type PushPlatformDto = z.infer<typeof pushPlatformSchema>;

export const registerPushDeviceSchema = z.object({
  token: z.string().trim().min(16).max(4096),
  platform: pushPlatformSchema,
  deviceId: z.string().trim().min(1).max(200).optional(),
  appVersion: z.string().trim().max(64).optional(),
  osVersion: z.string().trim().max(64).optional(),
  deviceModel: z.string().trim().max(120).optional(),
  locale: z.enum(['en', 'hi', 'pa']).optional(),
});
export type RegisterPushDeviceInput = z.infer<typeof registerPushDeviceSchema>;

export const unregisterPushDeviceSchema = z
  .object({
    token: z.string().trim().min(16).max(4096).optional(),
    deviceId: z.string().trim().min(1).max(200).optional(),
  })
  .refine((v) => Boolean(v.token || v.deviceId), {
    message: 'Either token or deviceId is required',
  });
export type UnregisterPushDeviceInput = z.infer<typeof unregisterPushDeviceSchema>;

export const updateNotificationPreferencesSchema = z.object({
  pushEnabled: z.boolean().optional(),
  tripUpdates: z.boolean().optional(),
  jobsAndBids: z.boolean().optional(),
  scheduleAndCompliance: z.boolean().optional(),
  paymentsAndBilling: z.boolean().optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietStartMinute: z.number().int().min(0).max(1439).optional(),
  quietEndMinute: z.number().int().min(0).max(1439).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});
export type UpdateNotificationPreferencesInput = z.infer<
  typeof updateNotificationPreferencesSchema
>;

export const testPushSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  body: z.string().trim().min(1).max(300).optional(),
  type: notificationTypeSchema.optional(),
});
export type TestPushInput = z.infer<typeof testPushSchema>;

export const notificationItemSchema = z.object({
  id: z.string().uuid(),
  type: notificationTypeSchema,
  title: z.string(),
  body: z.string().nullable(),
  href: z.string().nullable(),
  entityType: z.string().nullable(),
  entityId: z.string().nullable(),
  readAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  unread: z.boolean(),
});
export type NotificationItem = z.infer<typeof notificationItemSchema>;

export const updateRegionEnabledSchema = z.object({
  enabled: z.boolean(),
});
export type UpdateRegionEnabledInput = z.infer<typeof updateRegionEnabledSchema>;

// ─── M11 Disputes (WF-OPS-002) ───────────────────────────────────────────────

export const DisputeType = {
  WAITING_SURCHARGE: 'WAITING_SURCHARGE',
  MASS_SURCHARGE: 'MASS_SURCHARGE',
  DAMAGE: 'DAMAGE',
  CANCELLATION: 'CANCELLATION',
  GENERAL: 'GENERAL',
} as const;
export type DisputeType = (typeof DisputeType)[keyof typeof DisputeType];

export const DisputeStatus = {
  OPEN_TRIAGE: 'OPEN_TRIAGE',
  TRIAGED: 'TRIAGED',
  ESCALATED_STATE: 'ESCALATED_STATE',
  ESCALATED_SUPER: 'ESCALATED_SUPER',
  RESOLVED: 'RESOLVED',
  REJECTED: 'REJECTED',
  CLOSED: 'CLOSED',
} as const;
export type DisputeStatus = (typeof DisputeStatus)[keyof typeof DisputeStatus];

export const DisputeRuling = {
  FAVOR_SENDER: 'FAVOR_SENDER',
  FAVOR_CARRIER: 'FAVOR_CARRIER',
  SPLIT: 'SPLIT',
} as const;
export type DisputeRuling = (typeof DisputeRuling)[keyof typeof DisputeRuling];

export const DisputeFinancialAdjustment = {
  NONE: 'NONE',
  REFUND_SENDER: 'REFUND_SENDER',
  WAIVE_SURCHARGE: 'WAIVE_SURCHARGE',
  ADJUST_PAYOUT: 'ADJUST_PAYOUT',
} as const;
export type DisputeFinancialAdjustment =
  (typeof DisputeFinancialAdjustment)[keyof typeof DisputeFinancialAdjustment];

export const createDisputeSchema = z.object({
  jobId: z.string().uuid(),
  tripId: z.string().uuid().optional(),
  surchargeId: z.string().uuid().optional(),
  type: z.enum([
    'WAITING_SURCHARGE',
    'MASS_SURCHARGE',
    'DAMAGE',
    'CANCELLATION',
    'GENERAL',
  ]),
  reason: z.string().trim().min(3).max(120),
  description: z.string().trim().min(5).max(3000),
  disputedAmountCents: z.number().int().nonnegative().optional(),
  evidenceUrls: z.array(z.string().trim().min(1)).default([]),
});
export type CreateDisputeInput = z.infer<typeof createDisputeSchema>;

export const triageDisputeSchema = z.object({
  contactedSender: z.boolean().optional(),
  contactedCarrier: z.boolean().optional(),
  evidenceComplete: z.boolean().optional(),
  triageNotes: z.string().trim().max(3000).optional(),
});
export type TriageDisputeInput = z.infer<typeof triageDisputeSchema>;

export const escalateDisputeSchema = z.object({
  target: z.enum(['STATE', 'SUPER']),
  notes: z.string().trim().max(3000).optional(),
});
export type EscalateDisputeInput = z.infer<typeof escalateDisputeSchema>;

export const assignDisputeSchema = z.object({
  adminUserId: z.string().uuid(),
});
export type AssignDisputeInput = z.infer<typeof assignDisputeSchema>;

export const resolveDisputeSchema = z.object({
  ruling: z.enum(['FAVOR_SENDER', 'FAVOR_CARRIER', 'SPLIT']),
  rulingNotes: z.string().trim().min(3).max(3000),
  financialAdjustment: z
    .enum(['NONE', 'REFUND_SENDER', 'WAIVE_SURCHARGE', 'ADJUST_PAYOUT'])
    .default('NONE'),
  adjustmentAmountCents: z.number().int().nonnegative().optional(),
});
export type ResolveDisputeInput = z.infer<typeof resolveDisputeSchema>;

export const closeLocalDisputeSchema = z.object({
  notes: z.string().trim().max(3000).optional(),
});
export type CloseLocalDisputeInput = z.infer<typeof closeLocalDisputeSchema>;

export const listDisputesQuerySchema = z.object({
  status: z
    .enum([
      'OPEN_TRIAGE',
      'TRIAGED',
      'ESCALATED_STATE',
      'ESCALATED_SUPER',
      'RESOLVED',
      'REJECTED',
      'CLOSED',
    ])
    .optional(),
  type: z
    .enum([
      'WAITING_SURCHARGE',
      'MASS_SURCHARGE',
      'DAMAGE',
      'CANCELLATION',
      'GENERAL',
    ])
    .optional(),
  regionId: z.string().uuid().optional(),
  territoryId: z.string().uuid().optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type ListDisputesQuery = z.infer<typeof listDisputesQuerySchema>;

export type OpsDashboardStatsResponse = {
  role: AdminRole;
  scope: {
    type: 'NATIONAL' | 'STATE' | 'TERRITORY';
    regionCode?: string;
    regionName?: string;
    territoryCode?: string;
    territoryName?: string;
  };
  kpis: {
    activeCarriers: number;
    activeJobs: number;
    openDisputes: number;
    accruedRevenueCents: number;
    pendingCompliance?: number;
    prospectsInPipeline?: number;
    onboardingStuck?: number;
    firstLineDisputes?: number;
  };
  recentDisputes: Array<{
    id: string;
    disputeNumber: string;
    type: string;
    status: string;
    reason: string;
    disputedAmountCents: number | null;
    companyName: string;
    createdAt: string;
  }>;
  recentComplianceCases?: Array<{
    id: string;
    caseType: string;
    status: string;
    companyName: string;
    createdAt: string;
  }>;
  recentJobs?: Array<{
    id: string;
    title: string | null;
    status: string;
    pickupSuburb: string | null;
    dropoffSuburb: string | null;
    createdAt: string;
  }>;
  tasks?: Array<{
    id: string;
    kind: 'DISPUTE_TRIAGE' | 'PROSPECT_FOLLOWUP' | 'ONBOARDING_STUCK';
    title: string;
    description: string;
    href: string;
    dueText: string;
  }>;
};

export const addBdeCoachingNoteSchema = z.object({
  text: z.string().trim().min(3).max(2000),
});
export type AddBdeCoachingNoteInput = z.infer<typeof addBdeCoachingNoteSchema>;

export type BdeTeamMemberSummary = {
  id: string;
  name: string | null;
  email: string;
  phone: string | null;
  status: string;
  active: boolean;
  regionCode: string;
  territoryCode: string | null;
  territoryName: string | null;
  openTasksCount: number;
  overdueTasksCount: number;
  pipelineCount: number;
  slaStatus: 'GOOD' | 'WARNING' | 'BREACHED';
  accruedRevenueCents: number;
};

export type BdeTeamListResponse = {
  regionCode: string;
  regionName: string;
  members: BdeTeamMemberSummary[];
};

export type BdeTeamMemberDetail = BdeTeamMemberSummary & {
  createdAt: string;
  companyName: string | null;
  prospects: Array<{
    id: string;
    legalName: string;
    companyType: string;
    stage: string;
    contactName: string | null;
    email: string | null;
    phone: string | null;
    createdAt: string;
  }>;
  recentDisputes: Array<{
    id: string;
    disputeNumber: string;
    type: string;
    status: string;
    reason: string;
    disputedAmountCents: number | null;
    createdAt: string;
    isOverdue: boolean;
  }>;
  coachingNotes: Array<{
    id: string;
    authorId: string;
    authorName: string;
    text: string;
    createdAt: string;
  }>;
};

export const revealCarrierSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'Reason must be at least 5 characters')
    .max(500, 'Reason must be 500 characters or less'),
});
export type RevealCarrierInput = z.infer<typeof revealCarrierSchema>;





