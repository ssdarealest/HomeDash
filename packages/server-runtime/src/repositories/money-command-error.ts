export class MoneyCommandError extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message);
    this.name = 'MoneyCommandError';
  }
}
