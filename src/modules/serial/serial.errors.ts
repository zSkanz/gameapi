import { AppError } from '../../core/errors/app-error';

export const SerialErrors = {
  notFound: (gameId: string, serialKey: string) =>
    new AppError('SERIAL_NOT_FOUND', 404, 'Serial has not been initialized. Call /get first.', { details: { gameId, serialKey } }),
  exhausted: (gameId: string, serialKey: string, reason: string) =>
    new AppError('SERIAL_EXHAUSTED', 409, `No more serials can be issued (${reason}).`, { details: { gameId, serialKey, reason } }),
};
