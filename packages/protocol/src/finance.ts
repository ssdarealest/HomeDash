import { z } from 'zod';

export const AccountTypeSchema = z.enum(['shared_checking', 'personal_allowance', 'sinking_fund']);
export type AccountType = z.infer<typeof AccountTypeSchema>;

export const TransactionTypeSchema = z.enum(['income', 'expense', 'transfer']);
export type TransactionType = z.infer<typeof TransactionTypeSchema>;

export const TransactionSourceSchema = z.enum(['manual', 'android_push', 'bank_webhook', 'bill_ocr']);
export type TransactionSource = z.infer<typeof TransactionSourceSchema>;

export const FinanceAccountCreateSchema = z.object({
  householdId: z.string().uuid(),
  name: z.string().min(1).max(100),
  accountType: AccountTypeSchema.default('shared_checking'),
  currency: z.string().length(3).default('USD'),
  ownerMemberId: z.string().uuid().optional(),
});
export type FinanceAccountCreate = z.infer<typeof FinanceAccountCreateSchema>;

const transactionDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return value.slice(0, 4) !== '0000' && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'Must be a valid calendar date');

export const FinanceTransactionCreateSchema = z.object({
  householdId: z.string().uuid(),
  accountId: z.string().uuid(),
  targetAccountId: z.string().uuid().optional(),
  amountCents: z.number().int().safe().positive(),
  transactionType: TransactionTypeSchema,
  category: z.string().min(1).max(60),
  description: z.string().optional(),
  source: TransactionSourceSchema.default('manual'),
  transactionDate: transactionDateSchema.optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
}).superRefine((input, context) => {
  if (input.transactionType === 'transfer') {
    if (!input.targetAccountId || input.targetAccountId.toLowerCase() === input.accountId.toLowerCase()) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetAccountId'], message: 'A transfer requires a distinct destination account' });
    }
  } else if (input.targetAccountId !== undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetAccountId'], message: 'Only transfers accept a destination account' });
  }
});
export type FinanceTransactionCreate = z.infer<typeof FinanceTransactionCreateSchema>;

export const AndroidPushNotificationSchema = z.object({
  packageName: z.string().min(1),
  rawText: z.string().min(1),
  timestamp: z.number().int().positive(),
  accountId: z.string().uuid().optional(),
});
export type AndroidPushNotification = z.infer<typeof AndroidPushNotificationSchema>;

export const BillTypeSchema = z.enum(['electricity', 'water', 'internet', 'mobile_plan', 'other']);
export type BillType = z.infer<typeof BillTypeSchema>;

export const UtilityBillCreateSchema = z.object({
  householdId: z.string().uuid(),
  providerName: z.string().min(1).max(120),
  billType: BillTypeSchema,
  amountCents: z.number().int().safe().positive(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  billingPeriodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  billingPeriodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type UtilityBillCreate = z.infer<typeof UtilityBillCreateSchema>;
