import { AppError } from '../../core/errors/app-error';

export const StockErrors = {
  keyNotFound: (gameId: string, stockKey: string) =>
    new AppError('STOCK_KEY_NOT_FOUND', 404, 'Stock key has not been initialized. Call /get with expectedStock first.', {
      details: { gameId, stockKey },
    }),
};

/** Body validation codes, kept stable for clients. */
export const STOCK_INVALID_AMOUNT = 'STOCK_INVALID_AMOUNT';
export const STOCK_INVALID_DELTA = 'STOCK_INVALID_DELTA';
export const STOCK_INVALID_EXPECTED_STOCK = 'STOCK_INVALID_EXPECTED_STOCK';
export const STOCK_INVALID_TARGET_MAX = 'STOCK_INVALID_TARGET_MAX';
