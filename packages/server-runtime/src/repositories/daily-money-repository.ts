import type { DailyOpsService } from '../daily-ops-service';

/** Grocery and chore operations sharing the request's ledger transaction. */
export type DailyMoneyRepository = Pick<DailyOpsService,
  | 'getGroceryItems'
  | 'createGroceryItem'
  | 'checkGroceryItem'
  | 'checkoutGroceryList'
  | 'getChores'
  | 'createChore'
  | 'toggleChore'
  | 'verifyChore'
  | 'getMemberPoints'
>;
