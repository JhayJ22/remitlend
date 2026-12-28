import { z } from 'zod';

const e164PhoneRegex = /^\+?[1-9]\d{1,14}$/;

const perTypeOverridesSchema = z.record(z.string(), z.boolean()).default({});

// ISO date string validation
const isoDateString = z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
  message: 'Must be a valid ISO-8601 date string',
});

const leadHourSchema = z.union([
  z.literal(1),
  z.literal(6),
  z.literal(12),
  z.literal(24),
  z.literal(48),
  z.literal(72),
  z.literal(168),
]);

const minuteOfDaySchema = z.number().int().min(0).max(1439);

export const updateNotificationPreferencesSchema = z
  .object({
    emailEnabled: z.boolean(),
    smsEnabled: z.boolean(),
    inAppEnabled: z.boolean().default(true),
    phone: z.string().trim().max(20).nullable().optional(),
    perTypeOverrides: perTypeOverridesSchema.optional(),
    reminderLeadHours: z.array(leadHourSchema).min(1).max(7).default([24]),
    quietHoursStartMinutes: minuteOfDaySchema.nullable().optional(),
    quietHoursEndMinutes: minuteOfDaySchema.nullable().optional(),
    quietHoursTimezone: z.string().trim().min(1).max(64).default('UTC'),
    reminderConsent: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    const start = val.quietHoursStartMinutes ?? null;
    const end = val.quietHoursEndMinutes ?? null;
    if ((start == null) !== (end == null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'quietHoursStartMinutes and quietHoursEndMinutes must both be set or both be null',
        path: ['quietHoursStartMinutes'],
      });
    }
    if (start != null && end != null && start === end) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'quietHoursStartMinutes and quietHoursEndMinutes must differ',
        path: ['quietHoursEndMinutes'],
      });
    }
    // Controller enforces the same rule; validating here keeps the schema
    // self-contained for any other caller.
    if (val.smsEnabled && !val.phone?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Phone is required when SMS notifications are enabled',
        path: ['phone'],
      });
    }
    // Validate IANA-ish timezone by attempting resolution.
    try {
      Intl.DateTimeFormat('en-US', { timeZone: val.quietHoursTimezone }).format(new Date());
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'quietHoursTimezone must be a valid IANA timezone',
        path: ['quietHoursTimezone'],
      });
    }
  });

export const notificationPreferencesResponseSchema = z.object({
  emailEnabled: z.boolean(),
  smsEnabled: z.boolean(),
  inAppEnabled: z.boolean(),
  phone: z.string().nullable(),
  perTypeOverrides: perTypeOverridesSchema,
  reminderLeadHours: z.array(z.number().int()),
  quietHoursStartMinutes: z.number().int().nullable(),
  quietHoursEndMinutes: z.number().int().nullable(),
  quietHoursTimezone: z.string(),
  reminderConsent: z.boolean(),
  reminderConsentAt: z.string().nullable(),
});

export const getNotificationsQuerySchema = z.object({
  type: z
    .enum([
      'loan_approved',
      'repayment_due',
      'repayment_confirmed',
      'loan_defaulted',
      'score_changed',
    ])
    .optional(),
  status: z.enum(['unread', 'read', 'archived']).optional(),
  from: isoDateString.optional(),
  to: isoDateString.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const validateNotificationPhone = (phone: string | null): boolean => {
  if (!phone) return true;
  return e164PhoneRegex.test(phone);
};
