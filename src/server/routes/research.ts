import { Router } from 'express';
import {
  deleteResearchHistoryItem,
  listResearchHistory,
  runResearchAgent,
} from '../researchAgent.ts';

export const researchRouter = Router();

// 14. AI Legislative Research Agent (Tool-Calling Local LLM + Deterministic SQLite/FTS5 Tools)
researchRouter.get('/research/history', (_req, res) => {
  res.json({ items: listResearchHistory(40) });
});

researchRouter.post('/research/ask', async (req, res) => {
  const question = String(req.body?.question ?? '').trim();
  const sessionScope = String(req.body?.sessionScope ?? '').trim();
  const priorTurns = Array.isArray(req.body?.priorTurns)
    ? (req.body.priorTurns as Array<{ question: string; answer: string }>)
        .filter((t) => t && typeof t.question === 'string' && typeof t.answer === 'string')
        .slice(-3)
    : [];

  if (!question) {
    return res.status(400).json({ error: 'A legislative research question is required.' });
  }

  try {
    const record = await runResearchAgent({
      question,
      sessionScope,
      priorTurns,
    });
    res.json({ record });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Research agent execution failed.',
    });
  }
});

researchRouter.delete('/research/history/:id', (req, res) => {
  const deleted = deleteResearchHistoryItem(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Research record not found' });
  res.json({ deleted: true });
});
