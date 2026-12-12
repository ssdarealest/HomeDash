import type { UtilityBillCreate } from '@homedash/protocol';
import type { UtilityBillRecord } from '../finance-service';

export interface UtilityBillRepository {
  getBills(householdId: string, billType?: string): Promise<UtilityBillRecord[]>;
  createBill(input: UtilityBillCreate): Promise<UtilityBillRecord>;
}

export class InMemoryUtilityBillRepository implements UtilityBillRepository {
  private bills = new Map<string, UtilityBillRecord>();

  async getBills(householdId: string, billType?: string): Promise<UtilityBillRecord[]> {
    return Array.from(this.bills.values()).filter(
      bill => bill.householdId === householdId && (!billType || bill.billType === billType)
    );
  }

  async createBill(input: UtilityBillCreate): Promise<UtilityBillRecord> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const bill: UtilityBillRecord = {
      id,
      householdId: input.householdId,
      providerName: input.providerName,
      billType: input.billType,
      amountCents: input.amountCents,
      dueDate: input.dueDate,
      billingPeriodStart: input.billingPeriodStart,
      billingPeriodEnd: input.billingPeriodEnd,
      status: 'detected',
      createdAt: now,
      updatedAt: now,
    };
    this.bills.set(id, bill);
    return bill;
  }
}
