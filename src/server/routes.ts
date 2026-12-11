import { Router } from 'express';
import { bumpDbMutationVersion } from './db.ts';
import { authRouter, writeProtectionMiddleware } from './routes/auth.ts';
import { overviewRouter } from './routes/overview.ts';
import { billsRouter } from './routes/bills.ts';
import { politiciansRouter } from './routes/politicians.ts';
import { alertsRouter } from './routes/alerts.ts';
import { networkRouter } from './routes/network.ts';
import { tloRouter } from './routes/tlo.ts';
import { statutesRouter } from './routes/statutes.ts';
import { researchRouter } from './routes/research.ts';
import { rulesRouter } from './routes/rules.ts';
import { platformsRouter } from './routes/platforms.ts';
import { savedSearchesRouter } from './routes/savedSearches.ts';
import { hearingsRouter } from './routes/hearings.ts';

export const apiRouter = Router();

// Optional write/sync protection middleware (READ_ONLY_MODE / ADMIN_API_TOKEN)
apiRouter.use(writeProtectionMiddleware);

// Automatically invalidate cached aggregate views whenever a mutating API call succeeds
apiRouter.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        bumpDbMutationVersion();
      }
    });
  }
  next();
});

apiRouter.use(authRouter);
apiRouter.use(overviewRouter);
apiRouter.use(billsRouter);
apiRouter.use(politiciansRouter);
apiRouter.use(alertsRouter);
apiRouter.use(networkRouter);
apiRouter.use(tloRouter);
apiRouter.use(statutesRouter);
apiRouter.use(researchRouter);
apiRouter.use(rulesRouter);
apiRouter.use(platformsRouter);
apiRouter.use(savedSearchesRouter);
apiRouter.use(hearingsRouter);
