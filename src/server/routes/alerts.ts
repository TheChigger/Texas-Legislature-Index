import { Router } from 'express';
import { db, evaluateAlertRules } from '../db.ts';

export const alertsRouter = Router();

// 8. Automated Keyword Alerts
alertsRouter.get('/alerts', (_req, res) => {
  const rules = db
    .prepare(
      `SELECT r.id, r.name, r.query, r.session, r.chamber, r.committee, r.politician,
              r.is_active AS isActive, r.created_at AS createdAt,
              (SELECT COUNT(*) FROM alert_events e WHERE e.rule_id = r.id) AS matchCount
       FROM alert_rules r
       ORDER BY r.created_at DESC`
    )
    .all() as Array<{ isActive: number } & Record<string, unknown>>;

  const events = db
    .prepare(
      `SELECT e.id, e.rule_id AS ruleId, r.name AS ruleName, e.bill_id AS billId,
              b.bill_number AS billNumber, b.session, b.title AS billTitle,
              e.amendment_id AS amendmentId, e.match_type AS matchType,
              e.snippet, e.triggered_at AS triggeredAt, e.is_read AS isRead
       FROM alert_events e
       JOIN alert_rules r ON r.id = e.rule_id
       JOIN bills b ON b.id = e.bill_id
       ORDER BY e.is_read ASC, e.triggered_at DESC
       LIMIT 100`
    )
    .all() as Array<{ isRead: number } & Record<string, unknown>>;

  res.json({
    rules: rules.map((r) => ({ ...r, isActive: Boolean(r.isActive) })),
    events: events.map((e) => ({ ...e, isRead: Boolean(e.isRead) })),
  });
});

alertsRouter.post('/alerts/rules', (req, res) => {
  const { name, query, session = '', chamber = '', committee = '', politician = '' } = req.body ?? {};
  if (!name || !query) {
    return res.status(400).json({ error: 'name and query are required' });
  }
  const id = `rule-${Date.now()}`;
  db.prepare(
    `INSERT INTO alert_rules (id, name, query, session, chamber, committee, politician, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(id, name, query, session, chamber, committee, politician, new Date().toISOString());

  const alertsTriggered = evaluateAlertRules();
  res.status(201).json({ id, alertsTriggered });
});

alertsRouter.patch('/alerts/rules/:id', (req, res) => {
  const { isActive } = req.body ?? {};
  db.prepare(`UPDATE alert_rules SET is_active = ? WHERE id = ?`).run(isActive ? 1 : 0, req.params.id);
  const alertsTriggered = isActive ? evaluateAlertRules() : 0;
  res.json({ ok: true, alertsTriggered });
});

alertsRouter.delete('/alerts/rules/:id', (req, res) => {
  db.prepare(`DELETE FROM alert_rules WHERE id = ?`).run(req.params.id);
  res.json({ ok: true });
});

alertsRouter.post('/alerts/scan', (_req, res) => {
  const triggered = evaluateAlertRules();
  res.json({ triggered });
});

alertsRouter.patch('/alerts/events/:id/read', (req, res) => {
  const { isRead = true } = req.body ?? {};
  db.prepare(`UPDATE alert_events SET is_read = ? WHERE id = ?`).run(isRead ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

