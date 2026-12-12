import {
  FinanceAccountCreate,
  FinanceTransactionCreate,
  UtilityBillCreate,
} from '@homedash/protocol';
import {
  InMemoryUtilityBillRepository,
  type UtilityBillRepository,
} from './repositories/utility-bill-repository';
import {
  InMemoryFinanceLedgerRepository,
  safeMoneyNumber,
  validateFinanceTransaction,
  type FinanceLedgerRepository,
} from './repositories/finance-ledger-repository';

export interface FinanceAccountRecord {
  id: string;
  householdId: string;
  name: string;
  accountType: 'shared_checking' | 'personal_allowance' | 'sinking_fund';
  balanceCents: number;
  currency: string;
  ownerMemberId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinanceTransactionRecord {
  id: string;
  householdId: string;
  accountId: string;
  targetAccountId?: string;
  amountCents: number;
  transactionType: 'income' | 'expense' | 'transfer';
  category: string;
  description?: string;
  source: string;
  transactionDate: string;
  idempotencyKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UtilityBillRecord {
  id: string;
  householdId: string;
  providerName: string;
  billType: string;
  amountCents: number;
  dueDate: string;
  billingPeriodStart?: string;
  billingPeriodEnd?: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinanceServiceOptions {
  getHouseholdCompanionSecret?: (householdId: string) => Promise<string | null>;
  utilityBillRepository?: UtilityBillRepository;
  ledgerRepository?: FinanceLedgerRepository;
}

export class FinanceService {
  private ledgerRepository: FinanceLedgerRepository;
  private utilityBillRepository: UtilityBillRepository;
  private options: FinanceServiceOptions;

  constructor(opts?: FinanceServiceOptions) {
    this.options = opts || {};
    this.utilityBillRepository = opts?.utilityBillRepository ?? new InMemoryUtilityBillRepository();
    this.ledgerRepository = opts?.ledgerRepository ?? new InMemoryFinanceLedgerRepository();
  }

  async getCompanionSecret(householdId: string): Promise<string | null> {
    if (this.options.getHouseholdCompanionSecret) {
      return this.options.getHouseholdCompanionSecret(householdId);
    }
    return null;
  }

  // --- Accounts ---
  async getAccounts(householdId: string): Promise<FinanceAccountRecord[]> {
    return this.ledgerRepository.getAccounts(householdId);
  }

  async getAccount(id: string): Promise<FinanceAccountRecord | null> {
    return this.ledgerRepository.getAccount(id);
  }

  async createAccount(input: FinanceAccountCreate): Promise<FinanceAccountRecord> {
    return this.ledgerRepository.createAccount(input);
  }

  // --- Transactions ---
  async getTransactions(
    householdId: string,
    accountId?: string
  ): Promise<FinanceTransactionRecord[]> {
    return this.ledgerRepository.getTransactions(householdId, accountId);
  }

  async createTransaction(
    input: FinanceTransactionCreate
  ): Promise<FinanceTransactionRecord> {
    validateFinanceTransaction(input);
    return this.ledgerRepository.createTransaction(input);
  }

  // --- Sinking Funds ---
  async getSinkingFundsSummary(householdId: string): Promise<{
    totalSavedCents: number;
    funds: FinanceAccountRecord[];
  }> {
    const funds = (await this.getAccounts(householdId)).filter(
      (a) => a.householdId === householdId && a.accountType === 'sinking_fund'
    );
    const totalSavedCents = safeMoneyNumber(funds.reduce((acc, fund) => acc + BigInt(fund.balanceCents), 0n));
    return {
      totalSavedCents,
      funds,
    };
  }

  // --- Utility Bills & Spike Detection ---
  async getUtilityBills(
    householdId: string,
    billType?: string
  ): Promise<UtilityBillRecord[]> {
    return this.utilityBillRepository.getBills(householdId, billType);
  }

  async createUtilityBill(input: UtilityBillCreate): Promise<{
    bill: UtilityBillRecord;
    isSpike: boolean;
    percentageIncrease?: number;
    historicalAverageCents?: number;
  }> {
    // Calculate historical average for bills of same billType and provider
    const existing = (await this.utilityBillRepository.getBills(input.householdId, input.billType)).filter(
      (b) =>
        b.householdId === input.householdId &&
        b.billType === input.billType &&
        b.providerName.toLowerCase() === input.providerName.toLowerCase()
    );

    let isSpike = false;
    let percentageIncrease: number | undefined;
    let historicalAverageCents: number | undefined;

    if (existing.length > 0) {
      const sum = existing.reduce((acc, b) => acc + b.amountCents, 0);
      const avg = sum / existing.length;
      historicalAverageCents = Math.round(avg);

      if (input.amountCents > 1.25 * avg) {
        isSpike = true;
        percentageIncrease = Math.round(((input.amountCents - avg) / avg) * 100);
      }
    }

    const bill = await this.utilityBillRepository.createBill(input);

    return {
      bill,
      isSpike,
      percentageIncrease,
      historicalAverageCents,
    };
  }
}
