import type { NextFunction, Request, Response } from 'express';
import { findPartnerByApiKey, Partner, PartnerStore } from './store';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      partner?: Partner;
    }
  }
}

export function authenticatePartner(store: PartnerStore) {
  return (req: Request, res: Response, next: NextFunction) => {
    const apiKey = req.header('x-api-key');
    if (!apiKey) {
      return res.status(401).json({ error: 'missing_api_key' });
    }
    const partner = findPartnerByApiKey(store, apiKey);
    if (!partner) {
      return res.status(401).json({ error: 'invalid_api_key' });
    }
    req.partner = partner;
    return next();
  };
}
