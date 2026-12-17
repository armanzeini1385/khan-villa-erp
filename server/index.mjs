import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, withTransaction, resetDatabase } from './db.mjs';
import {
  verifyPassword, createSession, destroySession, getTokenFromRequest, sessionCookie, clearCookie, getSessionUser,
} from './auth.mjs';
import {
  ROLE_META, permsFor, hasPerm, menuFor, canUseSalesWorkspace, customerScope, visitsScope, tasksScope,
  canViewCustomer, canManageCustomer, assignableStaff, canManageProperty,
} from './permissions.mjs';
import { matchPropertyToCustomer, rankPropertiesForCustomer } from './matching.mjs';
import { approveContract, payCommission, commissionTotalFor, splitCommission, nextNumber } from './finance.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, '..', 'dist');
const PORT = Number(process.env.PORT || 4310);
const HOST = process.env.HOST || '127.0.0.1';
const DAY = 86400000;

const db = openDatabase();

const DEMO_ACCOUNTS = [
  { username: 'manager', role: 'executive_manager', label: 'مدیر مجموعه', hint: 'دسترسی کامل به فروش، گزارش‌ها و نمای مالی' },
  { username: 'sales.manager', role: 'sales_manager', label: 'مدیر فروش', hint: 'مدیریت همهٔ مشتریان، فایل‌ها، بازدیدها و وظایف' },
  { username: 'team.central', role: 'supervisor', label: 'سرپرست تیم مرکز', hint: 'فقط مشتریان، بازدیدها و وظایف تیم خودش' },
  { username: 'advisor.central1', role: 'advisor', label: 'مشاور املاک', hint: 'فقط مشتریان و وظایف خودش' },
  { username: 'finance.manager', role: 'finance_manager', label: 'مدیر مالی', hint: 'قراردادها، کمیسیون‌ها، تسویه‌ها و دفتر مالی' },
  { username: 'contract.manager', role: 'contract_manager', label: 'مسئول قراردادها', hint: 'ثبت و تأیید قرارداد و مشاهدهٔ خلاصهٔ مالی' },
  { username: 'accountant', role: 'accountant', label: 'حسابدار', hint: 'دفتر مالی و پرداخت نمایشی کمیسیون‌ها' },
  { username: 'admin', role: 'system_admin', label: 'مدیر سامانه', hint: 'تنظیمات محیط نمایشی، حسابرسی و بازنشانی دادهٔ ساختگی' },
];

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value, fallback = []) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function serializeCustomer(row) {
  if (!row) return row;
  return {
    ...row,
    preferred_regions: parseJson(row.preferred_regions),
    features: parseJson(row.features),
    tags: parseJson(row.tags),
  };
}

function serializeProperty(row) {
  if (!row) return row;
  return { ...row, features: parseJson(row.features) };
}

function audit(actor, action, entityType, entityId, details = null) {
  db.prepare('INSERT INTO audit_log (staff_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(actor?.id ?? null, action, entityType, entityId ?? null, details ? JSON.stringify(details) : null, nowIso());
}

function pushOutbox({ channel, recipient, template, body, related_type = null, related_id = null, dedupe_key }) {
  const res = db.prepare(`
    INSERT OR IGNORE INTO outbox (channel, recipient, template, body, status, related_type, related_id, dedupe_key, created_at)
    VALUES (?, ?, ?, ?, 'simulated', ?, ?, ?, ?)
  `).run(channel, recipient, template, body, related_type, related_id, dedupe_key, nowIso());
  return Number(res.changes) > 0 ? Number(res.lastInsertRowid) : null;
}

function environmentInfo() {
  const version = db.prepare("SELECT value FROM app_settings WHERE key = 'demo.seed_version'").get();
  return {
    demo: true,
    badge: 'DEMO ENVIRONMENT',
    tag: 'DEMO',
    seed_version: version?.value || 'unknown',
    server_time: nowIso(),
    real_delivery_enabled: false,
    real_payments_enabled: false,
  };
}

function mePayload(user) {
  return {
    user,
    role_meta: ROLE_META[user.role] || { label: user.role, short: user.role, color: '#6B7C8C' },
    permissions: permsFor(user.role),
    menu: menuFor(user),
    environment: environmentInfo(),
  };
}

function dayBounds(date = new Date()) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const end = new Date(start.getTime() + DAY);
  return [start.toISOString(), end.toISOString()];
}

function activeRules() {
  const row = db.prepare('SELECT * FROM matching_rules WHERE is_active = 1 ORDER BY id DESC LIMIT 1').get();
  if (!row) return { version: 'default', weights: {}, budget_lower_pct: 10, budget_upper_pct: 10 };
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    weights: parseJson(row.weights, {}),
    budget_lower_pct: row.budget_lower_pct,
    budget_upper_pct: row.budget_upper_pct,
  };
}

function toInt(value, field = 'شناسه') {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${field} نامعتبر است`);
  return n;
}

function money(value, field = 'مبلغ') {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${field} باید عددی نامنفی باشد`);
  return Math.round(n);
}

function optionalInt(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${field} نامعتبر است`);
  return Math.round(n);
}

function requireUser(req) {
  const user = getSessionUser(db, req);
  if (!user) throw new HttpError(401, 'ابتدا وارد سامانه شوید');
  return user;
}

function requirePerm(user, perm) {
  if (!hasPerm(user, perm)) throw new HttpError(403, 'شما به این بخش دسترسی ندارید');
}

function requireAnyPerm(user, perms) {
  if (!perms.some((p) => hasPerm(user, p))) throw new HttpError(403, 'شما به این بخش دسترسی ندارید');
}

function propertyVisibility(user) {
  if (hasPerm(user, 'properties.manage_all') || hasPerm(user, 'properties.approve')) return { sql: '1=1', params: [] };
  return { sql: "(p.status != 'pending_approval' OR p.assigned_staff_id = ?)", params: [user.id] };
}

function canEditProperty(user, property) {
  return hasPerm(user, 'properties.manage_all') || hasPerm(user, 'properties.approve')
    || (hasPerm(user, 'properties.manage_own') && property.assigned_staff_id === user.id);
}

function canManageVisit(user, visit) {
  if (hasPerm(user, 'visits.view_all')) return true;
  if (visit.staff_id === user.id || visit.created_by === user.id) return true;
  if (hasPerm(user, 'visits.view_team')) {
    const owner = db.prepare('SELECT supervisor_id FROM staff WHERE id = ?').get(visit.staff_id);
    return owner?.supervisor_id === user.id;
  }
  return false;
}

function canManageTask(user, task) {
  if (hasPerm(user, 'tasks.view_all')) return true;
  if (task.assignee_id === user.id) return true;
  if (hasPerm(user, 'tasks.view_team')) {
    const owner = db.prepare('SELECT supervisor_id FROM staff WHERE id = ?').get(task.assignee_id);
    return owner?.supervisor_id === user.id;
  }
  return false;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'حجم درخواست بیش از حد مجاز است'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'ساختار JSON درخواست نامعتبر است'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

// ---------------------------------------------------------------- dashboard

function financeSummary() {
  const contractsByStatus = db.prepare('SELECT status, COUNT(*) AS count FROM contracts GROUP BY status').all();
  const commissions = db.prepare('SELECT status, COUNT(*) AS count, COALESCE(SUM(amount_irr), 0) AS total FROM commissions GROUP BY status').all();
  const settlementRow = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(amount_irr), 0) AS total FROM settlements WHERE status = 'paid'").get();
  const ledger = db.prepare('SELECT direction, COALESCE(SUM(amount_irr), 0) AS total FROM ledger_entries GROUP BY direction').all();
  const inflow = Number(ledger.find((l) => l.direction === 'in')?.total || 0);
  const outflow = Number(ledger.find((l) => l.direction === 'out')?.total || 0);

  const now = new Date();
  const months = [];
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push({ key: d.toISOString().slice(0, 7), inflow: 0, outflow: 0 });
  }
  const monthRows = db.prepare(`
    SELECT substr(entry_date, 1, 7) AS ym,
           SUM(CASE WHEN direction = 'in' THEN amount_irr ELSE 0 END) AS inflow,
           SUM(CASE WHEN direction = 'out' THEN amount_irr ELSE 0 END) AS outflow
    FROM ledger_entries WHERE entry_date >= ? GROUP BY ym
  `).all(`${months[0].key}-01`);
  for (const m of months) {
    const row = monthRows.find((r) => r.ym === m.key);
    if (row) {
      m.inflow = Number(row.inflow || 0);
      m.outflow = Number(row.outflow || 0);
    }
  }
  const pendingCommissions = db.prepare(`
    SELECT cm.id, cm.code, cm.role_type, cm.amount_irr, cm.status, cm.created_at, s.full_name AS staff_name, ctr.code AS contract_code, ctr.id AS contract_id
    FROM commissions cm JOIN staff s ON s.id = cm.staff_id JOIN contracts ctr ON ctr.id = cm.contract_id
    WHERE cm.status = 'pending' ORDER BY cm.amount_irr DESC LIMIT 5
  `).all();
  const pendingContracts = db.prepare(`
    SELECT ctr.id, ctr.code, ctr.contract_type, ctr.total_amount_irr, ctr.deposit_irr, ctr.monthly_rent_irr, ctr.status, ctr.created_at,
           cu.full_name AS customer_name, p.title AS property_title
    FROM contracts ctr JOIN customers cu ON cu.id = ctr.customer_id JOIN properties p ON p.id = ctr.property_id
    WHERE ctr.status = 'pending_approval' ORDER BY ctr.created_at DESC LIMIT 5
  `).all();
  return {
    contracts_by_status: contractsByStatus,
    commissions_by_status: commissions,
    settlements: { count: Number(settlementRow.count), total: Number(settlementRow.total) },
    ledger: { inflow, outflow, net: inflow - outflow },
    monthly: months,
    pending_commissions: pendingCommissions,
    pending_contracts: pendingContracts,
  };
}

function salesDashboard(user) {
  const sc = customerScope(user, 'c');
  if (!sc) return null;
  const vSc = visitsScope(user, 'v');
  const tSc = tasksScope(user, 't');
  const now = new Date();
  const nowIsoStr = now.toISOString();
  const [todayStart, todayEnd] = dayBounds(now);
  const periodStart = new Date(now.getTime() - 30 * DAY).toISOString();

  const customersByStage = db.prepare(`SELECT c.stage, COUNT(*) AS count FROM customers c WHERE ${sc.sql} GROUP BY c.stage`).all(...sc.params);
  const totalCustomers = customersByStage.reduce((sum, r) => sum + Number(r.count), 0);
  const activeCustomers = customersByStage.filter((r) => !['won', 'lost'].includes(r.stage)).reduce((sum, r) => sum + Number(r.count), 0);
  const wonCustomers = Number(customersByStage.find((r) => r.stage === 'won')?.count || 0);
  const lostCustomers = Number(customersByStage.find((r) => r.stage === 'lost')?.count || 0);

  const propertyStatus = hasPerm(user, 'properties.view')
    ? db.prepare('SELECT p.status, COUNT(*) AS count FROM properties p WHERE ' + propertyVisibility(user).sql + ' GROUP BY p.status').all(...propertyVisibility(user).params)
    : [];

  const todayVisits = db.prepare(`
    SELECT v.id, v.code, v.title, v.start_at, v.end_at, v.status, v.location, v.staff_id,
           cu.full_name AS customer_name, p.title AS property_title, s.full_name AS staff_name
    FROM visits v JOIN customers cu ON cu.id = v.customer_id JOIN properties p ON p.id = v.property_id JOIN staff s ON s.id = v.staff_id
    WHERE ${vSc.sql} AND v.start_at >= ? AND v.start_at < ? ORDER BY v.start_at
  `).all(...vSc.params, todayStart, todayEnd);

  const upcomingVisits = db.prepare(`
    SELECT v.id, v.code, v.title, v.start_at, v.end_at, v.status, v.location, v.staff_id,
           cu.full_name AS customer_name, p.title AS property_title, s.full_name AS staff_name
    FROM visits v JOIN customers cu ON cu.id = v.customer_id JOIN properties p ON p.id = v.property_id JOIN staff s ON s.id = v.staff_id
    WHERE ${vSc.sql} AND v.status = 'scheduled' AND v.start_at >= ? ORDER BY v.start_at LIMIT 6
  `).all(...vSc.params, nowIsoStr);

  const visitCounts = db.prepare(`
    SELECT
      SUM(CASE WHEN v.status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN v.status = 'scheduled' THEN 1 ELSE 0 END) AS scheduled,
      SUM(CASE WHEN v.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
      SUM(CASE WHEN v.status = 'no_show' THEN 1 ELSE 0 END) AS no_show,
      COUNT(*) AS total
    FROM visits v WHERE ${vSc.sql}
  `).get(...vSc.params);

  const taskCounts = db.prepare(`
    SELECT
      SUM(CASE WHEN t.status != 'done' AND t.due_at < ? THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN t.status IN ('open', 'in_progress') THEN 1 ELSE 0 END) AS open,
      SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) AS done
    FROM tasks t WHERE ${tSc.sql}
  `).get(nowIsoStr, ...tSc.params);

  const overdueTasks = db.prepare(`
    SELECT t.id, t.code, t.title, t.due_at, t.priority, t.status, t.category, t.assignee_id,
           cu.full_name AS customer_name, s.full_name AS assignee_name
    FROM tasks t LEFT JOIN customers cu ON cu.id = t.customer_id JOIN staff s ON s.id = t.assignee_id
    WHERE ${tSc.sql} AND t.status != 'done' AND t.due_at < ? ORDER BY t.due_at LIMIT 6
  `).all(...tSc.params, nowIsoStr);

  const recentActivities = db.prepare(`
    SELECT a.id, a.type, a.title, a.body, a.happened_at, a.customer_id, cu.full_name AS customer_name, s.full_name AS staff_name
    FROM activities a JOIN customers c ON c.id = a.customer_id LEFT JOIN staff s ON s.id = a.staff_id
    JOIN customers cu ON cu.id = a.customer_id
    WHERE ${sc.sql} ORDER BY a.happened_at DESC LIMIT 8
  `).all(...sc.params);

  const dealCounts = db.prepare(`
    SELECT
      SUM(CASE WHEN d.status = 'won' THEN 1 ELSE 0 END) AS won,
      SUM(CASE WHEN d.status = 'lost' THEN 1 ELSE 0 END) AS lost,
      SUM(CASE WHEN d.status = 'open' THEN 1 ELSE 0 END) AS open,
      SUM(CASE WHEN d.status = 'won' AND d.closed_at >= ? THEN 1 ELSE 0 END) AS won_period
    FROM deals d JOIN customers c ON c.id = d.customer_id WHERE ${sc.sql}
  `).get(periodStart, ...sc.params);

  const advisorStats = db.prepare(`
    SELECT c.owner_staff_id AS staff_id, s.full_name, COUNT(*) AS customers,
           SUM(CASE WHEN c.status = 'won' THEN 1 ELSE 0 END) AS won,
           SUM(CASE WHEN c.status = 'lost' THEN 1 ELSE 0 END) AS lost
    FROM customers c JOIN staff s ON s.id = c.owner_staff_id
    WHERE ${sc.sql} GROUP BY c.owner_staff_id ORDER BY won DESC, customers DESC LIMIT 8
  `).all(...sc.params);

  return {
    total_customers: totalCustomers,
    active_customers: activeCustomers,
    won_customers: wonCustomers,
    lost_customers: lostCustomers,
    customers_by_stage: customersByStage,
    properties_by_status: propertyStatus,
    today_visits: todayVisits,
    upcoming_visits: upcomingVisits,
    visit_counts: visitCounts,
    task_counts: taskCounts,
    overdue_tasks: overdueTasks,
    recent_activities: recentActivities,
    deal_counts: dealCounts,
    advisor_stats: advisorStats,
  };
}

// ---------------------------------------------------------------- reports

function reportsPayload(user, daysParam) {
  const days = [7, 30, 90].includes(Number(daysParam)) ? Number(daysParam) : 30;
  const now = new Date();
  const periodStart = new Date(now.getTime() - days * DAY).toISOString();
  const periodStartDate = periodStart.slice(0, 10);
  let sales = null;
  let finance = null;
  let properties = null;

  const sc = customerScope(user, 'c');
  if (sc) {
    const vSc = visitsScope(user, 'v');
    const tSc = tasksScope(user, 't');
    const newCustomers = db.prepare(`SELECT COUNT(*) AS count FROM customers c WHERE ${sc.sql} AND c.created_at >= ?`).get(...sc.params, periodStart);
    const completedVisits = db.prepare(`SELECT COUNT(*) AS count FROM visits v WHERE ${vSc.sql} AND v.status = 'completed' AND v.start_at >= ?`).get(...vSc.params, periodStart);
    const activities = db.prepare(`SELECT COUNT(*) AS count FROM activities a JOIN customers c ON c.id = a.customer_id WHERE ${sc.sql} AND a.happened_at >= ?`).get(...sc.params, periodStart);
    const doneTasks = db.prepare(`SELECT COUNT(*) AS count FROM tasks t WHERE ${tSc.sql} AND t.status = 'done' AND t.completed_at >= ?`).get(...tSc.params, periodStart);
    const deals = db.prepare(`
      SELECT
        SUM(CASE WHEN d.status = 'won' AND d.closed_at >= ? THEN 1 ELSE 0 END) AS won,
        SUM(CASE WHEN d.status = 'lost' AND d.closed_at >= ? THEN 1 ELSE 0 END) AS lost,
        SUM(CASE WHEN d.status = 'open' THEN 1 ELSE 0 END) AS open
      FROM deals d JOIN customers c ON c.id = d.customer_id WHERE ${sc.sql}
    `).get(periodStart, periodStart, ...sc.params);
    const funnel = db.prepare(`SELECT c.stage, COUNT(*) AS count FROM customers c WHERE ${sc.sql} GROUP BY c.stage`).all(...sc.params);
    const leaderboard = db.prepare(`
      SELECT c.owner_staff_id AS staff_id, s.full_name,
             SUM(CASE WHEN c.created_at >= ? THEN 1 ELSE 0 END) AS new_customers,
             SUM(CASE WHEN c.status = 'won' THEN 1 ELSE 0 END) AS won,
             SUM(CASE WHEN c.status = 'lost' THEN 1 ELSE 0 END) AS lost,
             COUNT(*) AS total
      FROM customers c JOIN staff s ON s.id = c.owner_staff_id
      WHERE ${sc.sql} GROUP BY c.owner_staff_id ORDER BY won DESC, new_customers DESC
    `).all(periodStart, ...sc.params);
    const visitTrend = [];
    for (let i = 6; i >= 0; i -= 1) {
      const start = new Date(now.getTime() - i * DAY);
      const [s, e] = dayBounds(start);
      const row = db.prepare(`SELECT COUNT(*) AS count FROM visits v WHERE ${vSc.sql} AND v.status = 'completed' AND v.start_at >= ? AND v.start_at < ?`).get(...vSc.params, s, e);
      visitTrend.push({ date: s.slice(0, 10), label: new Intl.DateTimeFormat('fa-IR', { weekday: 'short' }).format(start), count: Number(row.count) });
    }
    sales = {
      new_customers: Number(newCustomers.count),
      completed_visits: Number(completedVisits.count),
      activities: Number(activities.count),
      done_tasks: Number(doneTasks.count),
      deals: { won: Number(deals.won || 0), lost: Number(deals.lost || 0), open: Number(deals.open || 0) },
      conversion_rate: Number(deals.won || 0) + Number(deals.lost || 0) > 0
        ? Math.round((Number(deals.won || 0) / (Number(deals.won || 0) + Number(deals.lost || 0))) * 100)
        : 0,
      funnel,
      leaderboard,
      visit_trend: visitTrend,
    };
  }

  if (hasPerm(user, 'properties.view')) {
    const vis = propertyVisibility(user);
    const rows = db.prepare(`SELECT p.status, COUNT(*) AS count FROM properties p WHERE ${vis.sql} GROUP BY p.status`).all(...vis.params);
    const byType = db.prepare(`SELECT p.property_type, COUNT(*) AS count FROM properties p WHERE ${vis.sql} AND p.status = 'active' GROUP BY p.property_type`).all(...vis.params);
    properties = { by_status: rows, active_by_type: byType };
  }

  if (hasPerm(user, 'finance.view') || hasPerm(user, 'reports.finance')) {
    const periodLedger = db.prepare(`
      SELECT kind, direction, COUNT(*) AS count, COALESCE(SUM(amount_irr), 0) AS total
      FROM ledger_entries WHERE entry_date >= ? GROUP BY kind, direction ORDER BY kind
    `).all(periodStartDate);
    const commissionsPeriod = db.prepare(`
      SELECT status, COUNT(*) AS count, COALESCE(SUM(amount_irr), 0) AS total FROM commissions WHERE created_at >= ? GROUP BY status
    `).all(periodStart);
    const summary = financeSummary();
    finance = {
      period_ledger: periodLedger,
      period_commissions: commissionsPeriod,
      monthly: summary.monthly,
      ledger: summary.ledger,
      contracts_by_status: summary.contracts_by_status,
    };
  }
  return { days, generated_at: nowIso(), sales, finance, properties };
}

// ---------------------------------------------------------------- assistant

function assistantQuery(user, message) {
  const text = String(message || '').trim();
  if (!text) throw new HttpError(400, 'متن پرسش را وارد کنید');
  const norm = text.replace(/ي/g, 'ی').replace(/ك/g, 'ک');
  const nowIsoStr = nowIso();
  const [todayStart, todayEnd] = dayBounds();
  const has = (words) => words.some((w) => norm.includes(w));
  const chips = [];
  if (canUseSalesWorkspace(user)) {
    chips.push('وظایف معوق من چیست؟', 'بازدیدهای امروز را بگو', 'وضعیت مشتریان فعال چگونه است؟', 'خلاصهٔ فایل‌های موجود');
  }
  if (hasPerm(user, 'finance.view') || hasPerm(user, 'reports.finance')) chips.push('خلاصهٔ مالی نمایشی');
  if (hasPerm(user, 'reports.view_all') || hasPerm(user, 'reports.view_team') || hasPerm(user, 'customers.view_own')) chips.push('عملکرد ۳۰ روز اخیر');
  chips.push('راهنمای پرسش‌ها');

  let intent = 'help';
  let answer = '';
  const bullets = [];
  const links = [];

  const wantsFinance = has(['مالی', 'کمیسیون', 'تسویه', 'دفتر', 'درآمد', 'پرداخت', 'قرارداد']);
  const wantsOverdue = has(['معوق', 'سررسید', 'عقب افتاده', 'دیرکرد']);
  const wantsTasks = has(['وظیفه', 'کارها', 'تسک']);
  const wantsVisits = has(['بازدید', 'جلسه', 'ملاقات']);
  const wantsProperties = has(['فایل', 'ملک', 'املاک', 'موجود']);
  const wantsCustomers = has(['مشتری', 'سرنخ', 'قیف', 'فروش']);
  const wantsPerformance = has(['عملکرد', 'گزارش', 'راندمان', 'آمار']);

  if (wantsFinance && !(hasPerm(user, 'finance.view') || hasPerm(user, 'reports.finance'))) {
    intent = 'denied';
    answer = 'شما مجوز مشاهدهٔ اطلاعات مالی را ندارید. این پرسش فقط برای نقش‌های مالی و مدیریت مجموعه قابل پاسخ است.';
  } else if (wantsOverdue && hasPerm(user, 'customers.view_own') === false && !hasPerm(user, 'tasks.view_all') && !hasPerm(user, 'tasks.view_team') && !hasPerm(user, 'tasks.view_own')) {
    intent = 'denied';
    answer = 'شما مجوز مشاهدهٔ وظایف را ندارید.';
  } else if (wantsOverdue && (hasPerm(user, 'tasks.view_all') || hasPerm(user, 'tasks.view_team') || hasPerm(user, 'tasks.view_own'))) {
    intent = 'overdue_tasks';
    const sc = tasksScope(user, 't');
    const rows = db.prepare(`
      SELECT t.id, t.code, t.title, t.due_at, t.priority, s.full_name AS assignee_name, cu.full_name AS customer_name
      FROM tasks t JOIN staff s ON s.id = t.assignee_id LEFT JOIN customers cu ON cu.id = t.customer_id
      WHERE ${sc.sql} AND t.status != 'done' AND t.due_at < ? ORDER BY t.due_at LIMIT 6
    `).all(...sc.params, nowIsoStr);
    const total = db.prepare(`SELECT COUNT(*) AS count FROM tasks t WHERE ${sc.sql} AND t.status != 'done' AND t.due_at < ?`).get(...sc.params, nowIsoStr);
    answer = `در محدودهٔ دسترسی شما ${Number(total.count)} وظیفهٔ معوق وجود دارد${rows.length ? '؛ نمونه‌ها:' : '.'}`;
    for (const r of rows) bullets.push(`${r.code} — ${r.title} (مسئول: ${r.assignee_name})`);
    links.push({ label: 'مشاهدهٔ وظایف معوق', href: '#/tasks?overdue=1' });
  } else if (wantsVisits && canUseSalesWorkspace(user) && (hasPerm(user, 'visits.view_all') || hasPerm(user, 'visits.view_team') || hasPerm(user, 'visits.view_own'))) {
    intent = 'today_visits';
    const sc = visitsScope(user, 'v');
    const rows = db.prepare(`
      SELECT v.id, v.title, v.start_at, v.status, cu.full_name AS customer_name, p.title AS property_title, s.full_name AS staff_name
      FROM visits v JOIN customers cu ON cu.id = v.customer_id JOIN properties p ON p.id = v.property_id JOIN staff s ON s.id = v.staff_id
      WHERE ${sc.sql} AND v.start_at >= ? AND v.start_at < ? ORDER BY v.start_at
    `).all(...sc.params, todayStart, todayEnd);
    answer = rows.length ? `امروز ${rows.length} جلسه/بازدید در محدودهٔ شما ثبت شده است:` : 'برای امروز جلسه یا بازدیدی در محدودهٔ دسترسی شما ثبت نشده است.';
    for (const r of rows) {
      const time = new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit' }).format(new Date(r.start_at));
      bullets.push(`${time} — ${r.title} | مشتری: ${r.customer_name} | مشاور: ${r.staff_name}`);
    }
    links.push({ label: 'باز کردن جلسات', href: '#/visits' });
  } else if (wantsProperties && hasPerm(user, 'properties.view')) {
    intent = 'properties';
    const vis = propertyVisibility(user);
    const statusRows = db.prepare(`SELECT p.status, COUNT(*) AS count FROM properties p WHERE ${vis.sql} GROUP BY p.status`).all(...vis.params);
    const active = Number(statusRows.find((r) => r.status === 'active')?.count || 0);
    answer = `در حال حاضر ${active} فایل فعال در محدودهٔ دید شما وجود دارد.`;
    const labels = { active: 'فعال', reserved: 'رزرو‌شده', sold: 'فروخته‌شده', rented: 'اجاره‌رفته', pending_approval: 'در انتظار تأیید', expired: 'منقضی' };
    for (const r of statusRows) bullets.push(`${labels[r.status] || r.status}: ${r.count} فایل`);
    links.push({ label: 'مشاهدهٔ فایل‌های ملکی', href: '#/properties' });
  } else if (wantsCustomers && canUseSalesWorkspace(user)) {
    intent = 'customers';
    const sc = customerScope(user, 'c');
    const stages = db.prepare(`SELECT c.stage, COUNT(*) AS count FROM customers c WHERE ${sc.sql} GROUP BY c.stage`).all(...sc.params);
    const stageTitles = Object.fromEntries(db.prepare('SELECT key, title FROM pipeline_stages').all().map((r) => [r.key, r.title]));
    const total = stages.reduce((s, r) => s + Number(r.count), 0);
    answer = `در محدودهٔ دسترسی شما ${total} مشتری/سرنخ ثبت شده است.`;
    for (const r of stages.filter((x) => !['lost'].includes(x.stage))) bullets.push(`${stageTitles[r.stage] || r.stage}: ${r.count}`);
    links.push({ label: 'مشاهدهٔ مشتریان', href: '#/customers' });
  } else if (wantsPerformance && (hasPerm(user, 'reports.view_all') || hasPerm(user, 'reports.view_team') || hasPerm(user, 'customers.view_own') || hasPerm(user, 'reports.finance'))) {
    intent = 'performance';
    const rep = reportsPayload(user, 30);
    if (rep.sales) {
      answer = `خلاصهٔ عملکرد ۳۰ روز اخیر در محدودهٔ شما:`;
      bullets.push(`مشتری جدید: ${rep.sales.new_customers}`);
      bullets.push(`بازدید تکمیل‌شده: ${rep.sales.completed_visits}`);
      bullets.push(`فعالیت ثبت‌شده: ${rep.sales.activities}`);
      bullets.push(`معاملهٔ موفق: ${rep.sales.deals.won} | ناموفق: ${rep.sales.deals.lost} | باز: ${rep.sales.deals.open}`);
    } else if (rep.finance) {
      answer = 'خلاصهٔ مالی ۳۰ روز اخیر:';
      bullets.push(`ورودی دفتر: ${rep.finance.ledger.inflow} ریال`);
      bullets.push(`خروجی دفتر: ${rep.finance.ledger.outflow} ریال`);
    } else if (rep.properties) {
      answer = 'خلاصهٔ فایل‌ها:';
      for (const r of rep.properties.by_status) bullets.push(`${r.status}: ${r.count}`);
    }
    links.push({ label: 'گزارش‌ها', href: '#/reports' });
  } else if (wantsFinance) {
    intent = 'finance';
    const s = financeSummary();
    const pending = s.commissions_by_status.find((r) => r.status === 'pending');
    const paid = s.commissions_by_status.find((r) => r.status === 'paid');
    answer = 'خلاصهٔ مالی محیط نمایشی (همهٔ مبالغ ساختگی هستند):';
    bullets.push(`کمیسیون در انتظار پرداخت: ${pending?.count || 0} مورد — ${pending?.total || 0} ریال`);
    bullets.push(`کمیسیون پرداخت‌شده: ${paid?.count || 0} مورد — ${paid?.total || 0} ریال`);
    bullets.push(`ورودی دفتر: ${s.ledger.inflow} ریال | خروجی: ${s.ledger.outflow} ریال | خالص: ${s.ledger.net} ریال`);
    bullets.push(`قرارداد در انتظار تأیید: ${s.pending_contracts.length} مورد`);
    links.push({ label: 'بخش مالی و قراردادها', href: '#/finance' });
  } else if (wantsTasks && (hasPerm(user, 'tasks.view_all') || hasPerm(user, 'tasks.view_team') || hasPerm(user, 'tasks.view_own'))) {
    intent = 'tasks';
    const sc = tasksScope(user, 't');
    const rows = db.prepare(`SELECT t.status, COUNT(*) AS count FROM tasks t WHERE ${sc.sql} GROUP BY t.status`).all(...sc.params);
    const total = rows.reduce((s, r) => s + Number(r.count), 0);
    answer = `در محدودهٔ شما ${total} وظیفه ثبت شده است.`;
    const labels = { open: 'باز', in_progress: 'در حال انجام', done: 'انجام‌شده' };
    for (const r of rows) bullets.push(`${labels[r.status] || r.status}: ${r.count}`);
    links.push({ label: 'وظایف', href: '#/tasks' });
  }

  if (!answer) {
    intent = 'help';
    answer = 'من دستیار محلی محیط نمایشی هستم و پاسخ‌ها را فقط از دادهٔ ساختگی همین پایگاه داده و در محدودهٔ دسترسی شما می‌سازم. نمونه پرسش‌ها:';
    for (const c of chips.slice(0, 4)) bullets.push(c);
  }
  return { intent, answer, bullets, links, chips, engine: 'local-rules-demo', generated_at: nowIso() };
}

// ---------------------------------------------------------------- request handler

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  // seg[0] === 'api'
  const r = seg.slice(1);
  const q = url.searchParams;

  // ---- auth (public)
  if (method === 'POST' && r[0] === 'auth' && r[1] === 'login') {
    const body = await readJson(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const row = db.prepare('SELECT * FROM staff WHERE username = ?').get(username);
    if (!row || !row.is_active || !verifyPassword(password, row.password_hash)) {
      throw new HttpError(401, 'نام کاربری یا رمز عبور نادرست است');
    }
    const { token } = createSession(db, row.id);
    audit({ id: row.id }, 'auth.login', 'staff', row.id);
    const user = getSessionUser(db, { headers: { authorization: `Bearer ${token}` } });
    return sendJson(res, 200, mePayload(user), { 'Set-Cookie': sessionCookie(token) });
  }
  if (method === 'POST' && r[0] === 'auth' && r[1] === 'demo-login') {
    const body = await readJson(req);
    const account = DEMO_ACCOUNTS.find((a) => a.username === String(body.username || ''));
    if (!account) throw new HttpError(400, 'حساب نمایشی انتخاب‌شده معتبر نیست');
    const row = db.prepare('SELECT * FROM staff WHERE username = ? AND is_active = 1').get(account.username);
    if (!row) throw new HttpError(404, 'حساب نمایشی پیدا نشد');
    const { token } = createSession(db, row.id);
    audit({ id: row.id }, 'auth.demo_login', 'staff', row.id);
    const user = getSessionUser(db, { headers: { authorization: `Bearer ${token}` } });
    return sendJson(res, 200, mePayload(user), { 'Set-Cookie': sessionCookie(token) });
  }
  if (method === 'GET' && r[0] === 'demo' && r[1] === 'accounts') {
    return sendJson(res, 200, { environment: environmentInfo(), password: 'demo1234', accounts: DEMO_ACCOUNTS });
  }
  if (method === 'POST' && r[0] === 'auth' && r[1] === 'logout') {
    const token = getTokenFromRequest(req);
    destroySession(db, token);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() });
  }

  // ---- everything below requires a session
  const user = requireUser(req);

  if (method === 'GET' && r[0] === 'auth' && r[1] === 'me') {
    return sendJson(res, 200, mePayload(user));
  }

  // ---- dashboard
  if (method === 'GET' && r[0] === 'dashboard') {
    requirePerm(user, 'dashboard.view');
    const canSales = canUseSalesWorkspace(user) && hasPerm(user, 'dashboard.view');
    const canFinance = hasPerm(user, 'finance.view') || hasPerm(user, 'contracts.view');
    const canAdmin = hasPerm(user, 'settings.manage') || hasPerm(user, 'audit.view');
    let roleKind = 'sales';
    if (!canSales && (canFinance || canAdmin)) roleKind = canFinance ? 'finance' : 'admin';
    const payload = {
      role_kind: roleKind,
      environment: environmentInfo(),
      sales: canSales ? salesDashboard(user) : null,
      finance: canFinance ? financeSummary() : null,
      admin: null,
    };
    if (canAdmin) {
      const counts = {};
      for (const t of ['staff', 'customers', 'properties', 'visits', 'tasks', 'deals', 'contracts', 'commissions', 'outbox', 'audit_log']) {
        counts[t] = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${t}`).get().count);
      }
      payload.admin = {
        counts,
        recent_audit: hasPerm(user, 'audit.view')
          ? db.prepare(`SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at, s.full_name AS staff_name
                        FROM audit_log a LEFT JOIN staff s ON s.id = a.staff_id ORDER BY a.id DESC LIMIT 8`).all()
          : [],
        can_reset: hasPerm(user, 'settings.manage') && user.role === 'system_admin',
      };
    }
    return sendJson(res, 200, payload);
  }

  // ---- customers
  if (r[0] === 'customers') {
    if (method === 'GET' && r.length === 1) {
      if (!canUseSalesWorkspace(user)) throw new HttpError(403, 'شما به بخش مشتریان دسترسی ندارید');
      const sc = customerScope(user, 'c');
      const where = [sc.sql];
      const params = [...sc.params];
      const keyword = String(q.get('q') || '').trim();
      if (keyword) {
        where.push('(c.full_name LIKE ? OR c.code LIKE ? OR c.phone LIKE ? OR COALESCE(c.company, \'\') LIKE ?)');
        const like = `%${keyword}%`;
        params.push(like, like, like, like);
      }
      const stage = q.get('stage');
      if (stage) { where.push('c.stage = ?'); params.push(stage); }
      const status = q.get('status');
      if (status) { where.push('c.status = ?'); params.push(status); }
      const requestType = q.get('request_type');
      if (requestType) { where.push('c.request_type = ?'); params.push(requestType); }
      const region = q.get('region');
      if (region) { where.push('c.preferred_regions LIKE ?'); params.push(`%${region}%`); }
      const owner = q.get('owner');
      if (owner) { where.push('c.owner_staff_id = ?'); params.push(Number(owner)); }
      const sortMap = {
        recent: 'c.updated_at DESC',
        created: 'c.created_at DESC',
        name: 'c.full_name ASC',
        followup: 'COALESCE(c.next_followup_at, \'9999\') ASC',
      };
      const orderBy = sortMap[q.get('sort')] || sortMap.recent;
      const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 300);
      const rows = db.prepare(`
        SELECT c.*, s.full_name AS owner_name, u.name AS unit_name,
               (SELECT COUNT(*) FROM activities a WHERE a.customer_id = c.id) AS activity_count
        FROM customers c LEFT JOIN staff s ON s.id = c.owner_staff_id LEFT JOIN units u ON u.id = s.unit_id
        WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ?
      `).all(...params, limit);
      const total = db.prepare(`SELECT COUNT(*) AS count FROM customers c WHERE ${sc.sql}`).get(...sc.params);
      const stages = db.prepare('SELECT key, title, kind, position FROM pipeline_stages WHERE active = 1 ORDER BY position').all();
      return sendJson(res, 200, { items: rows.map(serializeCustomer), total: Number(total.count), shown: rows.length, stages });
    }

    if (method === 'POST' && r.length === 1) {
      requirePerm(user, 'customers.manage');
      const body = await readJson(req);
      const fullName = String(body.full_name || '').trim();
      if (!fullName) throw new HttpError(400, 'نام مشتری الزامی است');
      const requestType = ['buy', 'rent'].includes(body.request_type) ? body.request_type : 'buy';
      const propertyType = String(body.property_type || 'آپارتمان').trim();
      let ownerId = user.id;
      if (body.owner_staff_id && Number(body.owner_staff_id) !== user.id) {
        if (!hasPerm(user, 'customers.view_all') || !assignableStaff(user, db, Number(body.owner_staff_id))) {
          throw new HttpError(403, 'امکان تخصیص این مشتری به کارمند انتخاب‌شده وجود ندارد');
        }
        ownerId = Number(body.owner_staff_id);
      }
      if (!hasPerm(user, 'customers.view_all') && !hasPerm(user, 'customers.view_team') && !hasPerm(user, 'customers.view_own')) {
        throw new HttpError(403, 'مجوز ثبت مشتری ندارید');
      }
      const now = nowIso();
      const id = withTransaction(db, () => {
        const code = nextNumber(db, 'customers', 'DEMO-CUS');
        const newId = Number(db.prepare(`
          INSERT INTO customers (code, full_name, company, customer_type, phone, national_id, request_type, property_type,
            budget_min_irr, budget_max_irr, deposit_budget_irr, rent_budget_irr, min_area, max_area, bedrooms,
            preferred_regions, features, stage, status, owner_staff_id, source, tags, notes, last_contact_at, next_followup_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'active', ?, ?, ?, ?, NULL, ?, ?, ?)
        `).run(
          code, fullName, body.company ? String(body.company).trim() : null,
          body.customer_type === 'company' ? 'company' : 'person',
          body.phone ? String(body.phone).trim() : null, body.national_id ? String(body.national_id).trim() : null,
          requestType, propertyType,
          requestType === 'buy' ? money(body.budget_min_irr, 'حداقل بودجه') : null,
          requestType === 'buy' ? money(body.budget_max_irr, 'حداکثر بودجه') : null,
          requestType === 'rent' ? money(body.deposit_budget_irr, 'ودیعه') : null,
          requestType === 'rent' ? money(body.rent_budget_irr, 'اجارهٔ ماهانه') : null,
          optionalInt(body.min_area, 'حداقل متراژ'), optionalInt(body.max_area, 'حداکثر متراژ'), optionalInt(body.bedrooms, 'تعداد اتاق'),
          JSON.stringify(Array.isArray(body.preferred_regions) ? body.preferred_regions.filter(Boolean) : []),
          JSON.stringify(Array.isArray(body.features) ? body.features.filter(Boolean) : []),
          ownerId, body.source ? String(body.source) : 'ثبت دستی نمایشی',
          JSON.stringify(['جدید']), body.notes ? String(body.notes) : null,
          body.next_followup_at || null, now, now,
        ).lastInsertRowid);
        db.prepare('INSERT INTO stage_history (customer_id, from_stage, to_stage, changed_by, note, created_at) VALUES (?, NULL, ?, ?, ?, ?)')
          .run(newId, 'new', user.id, 'ثبت مشتری جدید', now);
        db.prepare('INSERT INTO activities (customer_id, staff_id, type, title, body, happened_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(newId, user.id, 'note', 'ثبت پروندهٔ مشتری', `پروندهٔ نمایشی توسط ${user.full_name} ایجاد شد.`, now);
        audit(user, 'customer.create', 'customer', newId, { code, ownerId });
        return newId;
      });
      const row = db.prepare('SELECT c.*, s.full_name AS owner_name FROM customers c LEFT JOIN staff s ON s.id = c.owner_staff_id WHERE c.id = ?').get(id);
      return sendJson(res, 201, serializeCustomer(row));
    }

    if (r.length >= 2) {
      const customerId = toInt(r[1]);
      const customer = db.prepare('SELECT c.*, s.full_name AS owner_name, s.unit_id, u.name AS unit_name FROM customers c LEFT JOIN staff s ON s.id = c.owner_staff_id LEFT JOIN units u ON u.id = s.unit_id WHERE c.id = ?').get(customerId);
      if (!customer) throw new HttpError(404, 'مشتری پیدا نشد');
      if (!canUseSalesWorkspace(user) && !hasPerm(user, 'finance.view')) {
        // finance may read customer names through contracts, not customer detail
        throw new HttpError(403, 'شما به پروندهٔ مشتری دسترسی ندارید');
      }
      if (canUseSalesWorkspace(user) && !canViewCustomer(user, customer, db)) {
        throw new HttpError(403, 'این مشتری در محدودهٔ دسترسی شما نیست');
      }
      if (!canUseSalesWorkspace(user)) throw new HttpError(403, 'شما به پروندهٔ مشتری دسترسی ندارید');

      if (method === 'GET' && r.length === 2) {
        const activities = db.prepare(`
          SELECT a.*, s.full_name AS staff_name FROM activities a LEFT JOIN staff s ON s.id = a.staff_id
          WHERE a.customer_id = ? ORDER BY a.happened_at DESC LIMIT 60
        `).all(customerId);
        const visits = db.prepare(`
          SELECT v.id, v.code, v.title, v.start_at, v.end_at, v.status, v.result, v.location, p.title AS property_title, s.full_name AS staff_name
          FROM visits v LEFT JOIN properties p ON p.id = v.property_id LEFT JOIN staff s ON s.id = v.staff_id
          WHERE v.customer_id = ? ORDER BY v.start_at DESC LIMIT 20
        `).all(customerId);
        const tasks = db.prepare(`
          SELECT t.id, t.code, t.title, t.due_at, t.priority, t.status, t.category, s.full_name AS assignee_name
          FROM tasks t LEFT JOIN staff s ON s.id = t.assignee_id WHERE t.customer_id = ? ORDER BY t.due_at DESC LIMIT 20
        `).all(customerId);
        const deals = db.prepare(`
          SELECT d.id, d.code, d.title, d.stage, d.status, d.value_irr, d.opened_at, d.closed_at, d.loss_reason,
                 p.title AS property_title, p.code AS property_code, s.full_name AS owner_name
          FROM deals d LEFT JOIN properties p ON p.id = d.property_id LEFT JOIN staff s ON s.id = d.owner_staff_id
          WHERE d.customer_id = ? ORDER BY d.created_at DESC
        `).all(customerId);
        const history = db.prepare(`
          SELECT h.id, h.from_stage, h.to_stage, h.note, h.created_at, s.full_name AS staff_name
          FROM stage_history h LEFT JOIN staff s ON s.id = h.changed_by WHERE h.customer_id = ? ORDER BY h.id DESC
        `).all(customerId);
        return sendJson(res, 200, {
          customer: serializeCustomer(customer),
          activities, visits, tasks, deals, history,
          can_manage: canManageCustomer(user, customer, db),
          rules: activeRules(),
        });
      }

      if (method === 'PUT' && r.length === 2) {
        if (!canManageCustomer(user, customer, db)) throw new HttpError(403, 'امکان ویرایش این مشتری برای شما وجود ندارد');
        const body = await readJson(req);
        const fullName = body.full_name !== undefined ? String(body.full_name).trim() : customer.full_name;
        if (!fullName) throw new HttpError(400, 'نام مشتری الزامی است');
        let ownerId = customer.owner_staff_id;
        if (body.owner_staff_id !== undefined && Number(body.owner_staff_id) !== customer.owner_staff_id) {
          if (!hasPerm(user, 'customers.view_all') || !assignableStaff(user, db, Number(body.owner_staff_id))) {
            throw new HttpError(403, 'امکان تغییر مسئول این مشتری وجود ندارد');
          }
          ownerId = Number(body.owner_staff_id);
        }
        const requestType = body.request_type !== undefined ? (['buy', 'rent'].includes(body.request_type) ? body.request_type : customer.request_type) : customer.request_type;
        withTransaction(db, () => {
          db.prepare(`
            UPDATE customers SET full_name = ?, company = ?, customer_type = ?, phone = ?, national_id = ?, request_type = ?, property_type = ?,
              budget_min_irr = ?, budget_max_irr = ?, deposit_budget_irr = ?, rent_budget_irr = ?, min_area = ?, max_area = ?, bedrooms = ?,
              preferred_regions = ?, features = ?, tags = ?, notes = ?, next_followup_at = ?, owner_staff_id = ?, updated_at = ?
            WHERE id = ?
          `).run(
            fullName,
            body.company !== undefined ? (body.company ? String(body.company).trim() : null) : customer.company,
            body.customer_type !== undefined ? (body.customer_type === 'company' ? 'company' : 'person') : customer.customer_type,
            body.phone !== undefined ? (body.phone ? String(body.phone).trim() : null) : customer.phone,
            body.national_id !== undefined ? (body.national_id ? String(body.national_id).trim() : null) : customer.national_id,
            requestType,
            body.property_type !== undefined ? String(body.property_type).trim() : customer.property_type,
            body.budget_min_irr !== undefined ? money(body.budget_min_irr, 'حداقل بودجه') : customer.budget_min_irr,
            body.budget_max_irr !== undefined ? money(body.budget_max_irr, 'حداکثر بودجه') : customer.budget_max_irr,
            body.deposit_budget_irr !== undefined ? money(body.deposit_budget_irr, 'ودیعه') : customer.deposit_budget_irr,
            body.rent_budget_irr !== undefined ? money(body.rent_budget_irr, 'اجارهٔ ماهانه') : customer.rent_budget_irr,
            body.min_area !== undefined ? optionalInt(body.min_area, 'حداقل متراژ') : customer.min_area,
            body.max_area !== undefined ? optionalInt(body.max_area, 'حداکثر متراژ') : customer.max_area,
            body.bedrooms !== undefined ? optionalInt(body.bedrooms, 'تعداد اتاق') : customer.bedrooms,
            body.preferred_regions !== undefined ? JSON.stringify(Array.isArray(body.preferred_regions) ? body.preferred_regions.filter(Boolean) : []) : customer.preferred_regions,
            body.features !== undefined ? JSON.stringify(Array.isArray(body.features) ? body.features.filter(Boolean) : []) : customer.features,
            body.tags !== undefined ? JSON.stringify(Array.isArray(body.tags) ? body.tags.filter(Boolean) : []) : customer.tags,
            body.notes !== undefined ? (body.notes ? String(body.notes) : null) : customer.notes,
            body.next_followup_at !== undefined ? body.next_followup_at : customer.next_followup_at,
            ownerId, nowIso(), customerId,
          );
          audit(user, 'customer.update', 'customer', customerId, { ownerId, requestType });
        });
        const updated = db.prepare('SELECT c.*, s.full_name AS owner_name FROM customers c LEFT JOIN staff s ON s.id = c.owner_staff_id WHERE c.id = ?').get(customerId);
        return sendJson(res, 200, serializeCustomer(updated));
      }

      if (method === 'PATCH' && r.length === 3 && r[2] === 'stage') {
        if (!canManageCustomer(user, customer, db)) throw new HttpError(403, 'امکان تغییر مرحلهٔ این مشتری برای شما وجود ندارد');
        const body = await readJson(req);
        const stageRow = db.prepare('SELECT * FROM pipeline_stages WHERE key = ? AND active = 1').get(body.stage);
        if (!stageRow) throw new HttpError(400, 'مرحلهٔ انتخابی معتبر نیست');
        const now = nowIso();
        withTransaction(db, () => {
          db.prepare('UPDATE customers SET stage = ?, status = ?, updated_at = ?, last_contact_at = ? WHERE id = ?')
            .run(stageRow.key, stageRow.kind === 'won' ? 'won' : stageRow.kind === 'lost' ? 'lost' : 'active', now, now, customerId);
          db.prepare('INSERT INTO stage_history (customer_id, from_stage, to_stage, changed_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(customerId, customer.stage, stageRow.key, user.id, body.note ? String(body.note) : null, now);
          db.prepare('INSERT INTO activities (customer_id, staff_id, type, title, body, happened_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(customerId, user.id, 'note', 'تغییر مرحلهٔ قیف فروش', `مرحله از «${customer.stage}» به «${stageRow.key}» تغییر کرد.${body.note ? ` یادداشت: ${body.note}` : ''}`, now);
          audit(user, 'customer.stage', 'customer', customerId, { from: customer.stage, to: stageRow.key });
        });
        return sendJson(res, 200, { ok: true, stage: stageRow.key });
      }

      if (method === 'POST' && r.length === 3 && r[2] === 'activities') {
        if (!canManageCustomer(user, customer, db)) throw new HttpError(403, 'امکان ثبت فعالیت برای این مشتری وجود ندارد');
        const body = await readJson(req);
        const type = ['call', 'note', 'message', 'followup', 'meeting', 'proposal'].includes(body.type) ? body.type : 'note';
        const title = String(body.title || '').trim() || 'فعالیت نمایشی';
        const text = String(body.body || '').trim();
        if (!text) throw new HttpError(400, 'شرح فعالیت الزامی است');
        const now = nowIso();
        const result = withTransaction(db, () => {
          const actId = Number(db.prepare('INSERT INTO activities (customer_id, staff_id, type, title, body, happened_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(customerId, user.id, type, title, text, now).lastInsertRowid);
          db.prepare('UPDATE customers SET last_contact_at = ?, updated_at = ? WHERE id = ?').run(now, now, customerId);
          let outboxId = null;
          if (type === 'message') {
            outboxId = pushOutbox({
              channel: 'sms', recipient: customer.phone || `DEMO-PHONE-${customerId}`, template: 'پیام شبیه‌سازی‌شده',
              body: `${text} — این پیام در محیط نمایشی ثبت شد و هیچ پیام واقعی ارسال نشد.`,
              related_type: 'customer', related_id: customerId, dedupe_key: `manual-message:${customerId}:${Date.now()}`,
            });
          }
          audit(user, 'customer.activity', 'customer', customerId, { type, activityId: actId });
          return { actId, outboxId };
        });
        return sendJson(res, 201, { ok: true, activity_id: result.actId, outbox_id: result.outboxId, simulated: type === 'message' });
      }

      if (method === 'GET' && r.length === 3 && r[2] === 'matches') {
        if (!canUseSalesWorkspace(user)) throw new HttpError(403, 'دسترسی ندارید');
        const rules = activeRules();
        const properties = db.prepare("SELECT p.*, s.full_name AS assigned_name FROM properties p LEFT JOIN staff s ON s.id = p.assigned_staff_id WHERE p.status IN ('active', 'reserved') ORDER BY p.id").all();
        const ranked = rankPropertiesForCustomer(customer, properties, rules).filter((m) => m.score > 0).slice(0, 12);
        return sendJson(res, 200, {
          customer: { id: customer.id, code: customer.code, full_name: customer.full_name },
          rules,
          items: ranked.map((m) => ({ ...m, property: serializeProperty(m.property) })),
        });
      }

      if (method === 'POST' && r.length === 3 && r[2] === 'proposals') {
        if (!canManageCustomer(user, customer, db)) throw new HttpError(403, 'امکان ثبت پیشنهاد برای این مشتری وجود ندارد');
        const body = await readJson(req);
        const propertyId = toInt(body.property_id, 'فایل ملکی');
        const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
        if (!property) throw new HttpError(404, 'فایل ملکی پیدا نشد');
        if (!['active', 'reserved'].includes(property.status)) throw new HttpError(409, 'این فایل در وضعیت قابل پیشنهاد نیست');
        if (!['sms', 'telegram', 'whatsapp', 'email'].includes(body.channel)) throw new HttpError(400, 'کانال ارسال معتبر نیست');
        const rules = activeRules();
        const match = matchPropertyToCustomer(customer, property, rules);
        const text = String(body.message || '').trim() || `پیشنهاد فایل «${property.title}» با امتیاز تطبیق ${match.score}٪ برای شما آماده شده است.`;
        const channelLabels = { sms: 'پیامک', telegram: 'تلگرام', whatsapp: 'واتساپ', email: 'ایمیل' };
        const now = nowIso();
        const result = withTransaction(db, () => {
          const actId = Number(db.prepare('INSERT INTO activities (customer_id, property_id, staff_id, type, title, body, happened_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(customerId, propertyId, user.id, 'proposal', `ارائهٔ پیشنهاد فایل (${match.score}٪ تطبیق)`,
              `${text} — کانال: ${channelLabels[body.channel]} (ارسال شبیه‌سازی‌شده، بدون ارسال واقعی)`, now).lastInsertRowid);
          db.prepare('UPDATE customers SET last_contact_at = ?, updated_at = ? WHERE id = ?').run(now, now, customerId);
          const outboxId = pushOutbox({
            channel: body.channel,
            recipient: body.channel === 'email' ? `demo.customer.${customerId}@khanvilla.example` : (body.channel === 'sms' ? (customer.phone || `DEMO-PHONE-${customerId}`) : `@demo_customer_${customerId}`),
            template: 'پیشنهاد فایل ملکی',
            body: `${text} (فایل ${property.code} — امتیاز تطبیق ${match.score}٪) — ارسال واقعی در محیط نمایشی غیرفعال است.`,
            related_type: 'customer', related_id: customerId,
            dedupe_key: `proposal:${customerId}:${propertyId}:${Date.now()}`,
          });
          audit(user, 'customer.proposal', 'customer', customerId, { propertyId, channel: body.channel, score: match.score, outboxId });
          return { actId, outboxId };
        });
        return sendJson(res, 201, {
          ok: true, activity_id: result.actId, outbox_id: result.outboxId, simulated: true,
          channel: body.channel, match: { score: match.score, reasons: match.reasons, misses: match.misses },
        });
      }
    }
  }

  // ---- properties
  if (r[0] === 'properties') {
    if (!hasPerm(user, 'properties.view') && !hasPerm(user, 'finance.view')) throw new HttpError(403, 'شما به بخش فایل‌های ملکی دسترسی ندارید');

    if (method === 'GET' && r.length === 1) {
      requirePerm(user, 'properties.view');
      const vis = propertyVisibility(user);
      const where = [vis.sql];
      const params = [...vis.params];
      const keyword = String(q.get('q') || '').trim();
      if (keyword) {
        where.push('(p.title LIKE ? OR p.code LIKE ? OR p.region LIKE ? OR p.address LIKE ?)');
        const like = `%${keyword}%`;
        params.push(like, like, like, like);
      }
      for (const [key, col] of [['status', 'p.status'], ['deal_type', 'p.deal_type'], ['property_type', 'p.property_type'], ['region', 'p.region']]) {
        if (q.get(key)) { where.push(`${col} = ?`); params.push(q.get(key)); }
      }
      if (q.get('mine') === '1') { where.push('p.assigned_staff_id = ?'); params.push(user.id); }
      const rows = db.prepare(`
        SELECT p.*, s.full_name AS assigned_name, rv.full_name AS reviewer_name
        FROM properties p LEFT JOIN staff s ON s.id = p.assigned_staff_id LEFT JOIN staff rv ON rv.id = p.reviewer_id
        WHERE ${where.join(' AND ')} ORDER BY CASE p.status WHEN 'pending_approval' THEN 0 WHEN 'active' THEN 1 WHEN 'reserved' THEN 2 ELSE 3 END, p.updated_at DESC LIMIT 200
      `).all(...params);
      const statusRows = db.prepare(`SELECT p.status, COUNT(*) AS count FROM properties p WHERE ${vis.sql} GROUP BY p.status`).all(...vis.params);
      const regions = db.prepare('SELECT DISTINCT region FROM properties ORDER BY region').all().map((x) => x.region);
      return sendJson(res, 200, {
        items: rows.map(serializeProperty), status_counts: statusRows, regions,
        can_approve: hasPerm(user, 'properties.approve'), can_manage_all: hasPerm(user, 'properties.manage_all'),
      });
    }

    if (method === 'POST' && r.length === 1) {
      if (!hasPerm(user, 'properties.manage_own') && !hasPerm(user, 'properties.manage_all')) throw new HttpError(403, 'مجوز ثبت فایل ملکی را ندارید');
      const body = await readJson(req);
      const title = String(body.title || '').trim();
      if (!title) throw new HttpError(400, 'عنوان فایل الزامی است');
      const dealType = body.deal_type === 'rent' ? 'rent' : 'sale';
      const propertyType = String(body.property_type || 'آپارتمان').trim();
      const region = String(body.region || '').trim();
      if (!region) throw new HttpError(400, 'منطقه الزامی است');
      const area = optionalInt(body.area, 'متراژ');
      if (!area) throw new HttpError(400, 'متراژ الزامی است');
      const price = money(body.price_irr, 'قیمت');
      const deposit = money(body.deposit_irr, 'ودیعه');
      const monthly = money(body.monthly_rent_irr, 'اجارهٔ ماهانه');
      if (dealType === 'sale' && !price) throw new HttpError(400, 'برای فایل فروشی، قیمت الزامی است');
      if (dealType === 'rent' && !deposit && !monthly) throw new HttpError(400, 'برای فایل اجاره‌ای، ودیعه یا اجارهٔ ماهانه الزامی است');
      let assigned = user.id;
      if (body.assigned_staff_id && Number(body.assigned_staff_id) !== user.id) {
        if (!hasPerm(user, 'properties.manage_all') || !assignableStaff(user, db, Number(body.assigned_staff_id))) {
          throw new HttpError(403, 'امکان تخصیص فایل به کارمند انتخاب‌شده وجود ندارد');
        }
        assigned = Number(body.assigned_staff_id);
      }
      const autoApprove = hasPerm(user, 'properties.approve');
      const now = nowIso();
      const id = withTransaction(db, () => {
        const newId = Number(db.prepare(`
          INSERT INTO properties (code, title, owner_name, owner_phone, property_type, deal_type, region, address, area, bedrooms, bathrooms,
            floor, total_floors, build_year, price_irr, deposit_irr, monthly_rent_irr, features, status, assigned_staff_id, reviewer_id,
            valid_until, description, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          nextNumber(db, 'properties', 'DEMO-PRP'), title, String(body.owner_name || 'مالک نمایشی').trim(), body.owner_phone ? String(body.owner_phone).trim() : null,
          propertyType, dealType, region, String(body.address || 'آدرس نمایشی ثبت نشده').trim(), area,
          optionalInt(body.bedrooms, 'اتاق خواب'), optionalInt(body.bathrooms, 'سرویس'), optionalInt(body.floor, 'طبقه'), optionalInt(body.total_floors, 'تعداد طبقات'),
          optionalInt(body.build_year, 'سال ساخت'), dealType === 'sale' ? price : null, dealType === 'rent' ? deposit : null, dealType === 'rent' ? monthly : null,
          JSON.stringify(Array.isArray(body.features) ? body.features.filter(Boolean) : []),
          autoApprove ? 'active' : 'pending_approval', assigned, autoApprove ? user.id : null,
          body.valid_until || new Date(Date.now() + 30 * DAY).toISOString(),
          body.description ? String(body.description) : null, now, now,
        ).lastInsertRowid);
        audit(user, 'property.create', 'property', newId, { dealType, status: autoApprove ? 'active' : 'pending_approval' });
        return newId;
      });
      const row = db.prepare('SELECT p.*, s.full_name AS assigned_name FROM properties p LEFT JOIN staff s ON s.id = p.assigned_staff_id WHERE p.id = ?').get(id);
      return sendJson(res, 201, serializeProperty(row));
    }

    if (r.length >= 2) {
      const propertyId = toInt(r[1]);
      const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
      if (!property) throw new HttpError(404, 'فایل ملکی پیدا نشد');
      const vis = propertyVisibility(user);
      const visible = db.prepare(`SELECT 1 AS ok FROM properties p WHERE p.id = ? AND ${vis.sql}`).get(propertyId, ...vis.params);
      if (!visible) throw new HttpError(403, 'این فایل در محدودهٔ دسترسی شما نیست');

      if (method === 'GET' && r.length === 2) {
        requirePerm(user, 'properties.view');
        const row = db.prepare(`
          SELECT p.*, s.full_name AS assigned_name, rv.full_name AS reviewer_name
          FROM properties p LEFT JOIN staff s ON s.id = p.assigned_staff_id LEFT JOIN staff rv ON rv.id = p.reviewer_id WHERE p.id = ?
        `).get(propertyId);
        const deals = db.prepare(`
          SELECT d.id, d.code, d.status, d.stage, d.value_irr, cu.full_name AS customer_name
          FROM deals d JOIN customers cu ON cu.id = d.customer_id WHERE d.property_id = ? ORDER BY d.id DESC
        `).all(propertyId);
        return sendJson(res, 200, { property: serializeProperty(row), deals, can_edit: canEditProperty(user, property) });
      }

      if (method === 'PUT' && r.length === 2) {
        if (!canEditProperty(user, property)) throw new HttpError(403, 'امکان ویرایش این فایل برای شما وجود ندارد');
        const body = await readJson(req);
        const title = body.title !== undefined ? String(body.title).trim() : property.title;
        if (!title) throw new HttpError(400, 'عنوان فایل الزامی است');
        const dealType = body.deal_type !== undefined ? (body.deal_type === 'rent' ? 'rent' : 'sale') : property.deal_type;
        const price = body.price_irr !== undefined ? money(body.price_irr, 'قیمت') : property.price_irr;
        const deposit = body.deposit_irr !== undefined ? money(body.deposit_irr, 'ودیعه') : property.deposit_irr;
        const monthly = body.monthly_rent_irr !== undefined ? money(body.monthly_rent_irr, 'اجارهٔ ماهانه') : property.monthly_rent_irr;
        if (dealType === 'sale' && !price) throw new HttpError(400, 'برای فایل فروشی، قیمت الزامی است');
        if (dealType === 'rent' && !deposit && !monthly) throw new HttpError(400, 'برای فایل اجاره‌ای، ودیعه یا اجارهٔ ماهانه الزامی است');
        const canApprove = hasPerm(user, 'properties.approve');
        const wasPending = property.status === 'pending_approval';
        withTransaction(db, () => {
          db.prepare(`
            UPDATE properties SET title = ?, owner_name = ?, owner_phone = ?, property_type = ?, deal_type = ?, region = ?, address = ?, area = ?,
              bedrooms = ?, bathrooms = ?, floor = ?, total_floors = ?, build_year = ?, price_irr = ?, deposit_irr = ?, monthly_rent_irr = ?,
              features = ?, description = ?, valid_until = ?, status = ?, reviewer_id = ?, updated_at = ?
            WHERE id = ?
          `).run(
            title,
            body.owner_name !== undefined ? String(body.owner_name).trim() : property.owner_name,
            body.owner_phone !== undefined ? (body.owner_phone ? String(body.owner_phone).trim() : null) : property.owner_phone,
            body.property_type !== undefined ? String(body.property_type).trim() : property.property_type,
            dealType,
            body.region !== undefined ? String(body.region).trim() : property.region,
            body.address !== undefined ? String(body.address).trim() : property.address,
            body.area !== undefined ? optionalInt(body.area, 'متراژ') : property.area,
            body.bedrooms !== undefined ? optionalInt(body.bedrooms, 'اتاق خواب') : property.bedrooms,
            body.bathrooms !== undefined ? optionalInt(body.bathrooms, 'سرویس') : property.bathrooms,
            body.floor !== undefined ? optionalInt(body.floor, 'طبقه') : property.floor,
            body.total_floors !== undefined ? optionalInt(body.total_floors, 'تعداد طبقات') : property.total_floors,
            body.build_year !== undefined ? optionalInt(body.build_year, 'سال ساخت') : property.build_year,
            dealType === 'sale' ? price : null, dealType === 'rent' ? deposit : null, dealType === 'rent' ? monthly : null,
            body.features !== undefined ? JSON.stringify(Array.isArray(body.features) ? body.features.filter(Boolean) : []) : property.features,
            body.description !== undefined ? (body.description ? String(body.description) : null) : property.description,
            body.valid_until !== undefined ? body.valid_until : property.valid_until,
            canApprove || !wasPending ? property.status : 'pending_approval',
            !wasPending ? property.reviewer_id : (canApprove ? user.id : null),
            nowIso(), propertyId,
          );
          audit(user, 'property.update', 'property', propertyId, { dealType });
        });
        const row = db.prepare('SELECT p.*, s.full_name AS assigned_name FROM properties p LEFT JOIN staff s ON s.id = p.assigned_staff_id WHERE p.id = ?').get(propertyId);
        return sendJson(res, 200, serializeProperty(row));
      }

      if (method === 'POST' && r.length === 3 && r[2] === 'approve') {
        requirePerm(user, 'properties.approve');
        if (property.status !== 'pending_approval') throw new HttpError(409, 'این فایل در وضعیت در انتظار تأیید نیست');
        withTransaction(db, () => {
          db.prepare("UPDATE properties SET status = 'active', reviewer_id = ?, updated_at = ? WHERE id = ?").run(user.id, nowIso(), propertyId);
          audit(user, 'property.approve', 'property', propertyId, {});
        });
        return sendJson(res, 200, { ok: true, status: 'active' });
      }

      if (method === 'PATCH' && r.length === 3 && r[2] === 'status') {
        if (!canEditProperty(user, property)) throw new HttpError(403, 'امکان تغییر وضعیت این فایل برای شما وجود ندارد');
        const body = await readJson(req);
        if (!['active', 'reserved', 'sold', 'rented', 'expired'].includes(body.status)) throw new HttpError(400, 'وضعیت انتخابی معتبر نیست');
        withTransaction(db, () => {
          db.prepare('UPDATE properties SET status = ?, updated_at = ? WHERE id = ?').run(body.status, nowIso(), propertyId);
          audit(user, 'property.status', 'property', propertyId, { from: property.status, to: body.status });
        });
        return sendJson(res, 200, { ok: true, status: body.status });
      }
    }
  }

  // ---- pipeline
  if (r[0] === 'pipeline') {
    if (method === 'GET' && r.length === 1) {
      requirePerm(user, 'pipeline.view');
      const sc = customerScope(user, 'c');
      if (!sc) throw new HttpError(403, 'دسترسی ندارید');
      const stages = db.prepare('SELECT key, title, position, kind FROM pipeline_stages WHERE active = 1 ORDER BY position').all();
      const customers = db.prepare(`
        SELECT c.id, c.code, c.full_name, c.stage, c.status, c.request_type, c.property_type, c.preferred_regions, c.tags,
               c.budget_max_irr, c.budget_min_irr, c.deposit_budget_irr, c.rent_budget_irr, c.next_followup_at, c.updated_at,
               s.full_name AS owner_name, c.owner_staff_id
        FROM customers c LEFT JOIN staff s ON s.id = c.owner_staff_id WHERE ${sc.sql}
        ORDER BY CASE WHEN c.next_followup_at IS NULL THEN 1 ELSE 0 END, c.next_followup_at, c.updated_at DESC
      `).all(...sc.params);
      const deals = db.prepare(`
        SELECT d.id, d.code, d.title, d.stage, d.status, d.value_irr, d.opened_at, d.expected_close_at, d.closed_at, d.loss_reason,
               d.customer_id, d.property_id, cu.full_name AS customer_name, p.title AS property_title, s.full_name AS owner_name
        FROM deals d JOIN customers c ON c.id = d.customer_id JOIN customers cu ON cu.id = d.customer_id
        LEFT JOIN properties p ON p.id = d.property_id LEFT JOIN staff s ON s.id = d.owner_staff_id
        WHERE ${sc.sql} ORDER BY d.created_at DESC
      `).all(...sc.params);
      return sendJson(res, 200, { stages, customers: customers.map(serializeCustomer), deals });
    }
    if (method === 'PATCH' && r.length === 3 && r[1] === 'deals' && r[2]) {
      requirePerm(user, 'pipeline.manage');
      const dealId = toInt(r[2], 'فرصت');
      const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(dealId);
      if (!deal) throw new HttpError(404, 'فرصت پیدا نشد');
      const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(deal.customer_id);
      if (!canManageCustomer(user, customer, db)) throw new HttpError(403, 'این فرصت در محدودهٔ دسترسی شما نیست');
      const body = await readJson(req);
      if (!['negotiation', 'preliminary', 'contract', 'won', 'lost'].includes(body.stage)) throw new HttpError(400, 'مرحلهٔ فرصت معتبر نیست');
      if (deal.status !== 'open') throw new HttpError(409, 'این فرصت بسته شده است و قابل تغییر نیست');
      const now = nowIso();
      withTransaction(db, () => {
        const closing = body.stage === 'won' || body.stage === 'lost';
        db.prepare(`UPDATE deals SET stage = ?, status = ?, closed_at = ?, loss_reason = ? WHERE id = ?`)
          .run(body.stage, closing ? body.stage : 'open', closing ? now : null, body.stage === 'lost' ? (body.loss_reason ? String(body.loss_reason) : 'انصراف مشتری') : null, dealId);
        if (closing) {
          const cStage = body.stage === 'won' ? 'won' : 'lost';
          db.prepare('UPDATE customers SET stage = ?, status = ?, updated_at = ?, last_contact_at = ? WHERE id = ?')
            .run(cStage, cStage, now, now, deal.customer_id);
          db.prepare('INSERT INTO stage_history (customer_id, from_stage, to_stage, changed_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(deal.customer_id, customer.stage, cStage, user.id, `بستن فرصت ${deal.code}`, now);
        }
        audit(user, 'deal.stage', 'deal', dealId, { from: deal.stage, to: body.stage });
      });
      return sendJson(res, 200, { ok: true, stage: body.stage });
    }
  }

  if (r[0] === 'deals' && method === 'POST' && r.length === 1) {
    requirePerm(user, 'pipeline.manage');
    const body = await readJson(req);
    const customerId = toInt(body.customer_id, 'مشتری');
    const propertyId = toInt(body.property_id, 'فایل ملکی');
    const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
    if (!customer) throw new HttpError(404, 'مشتری پیدا نشد');
    if (!canManageCustomer(user, customer, db)) throw new HttpError(403, 'این مشتری در محدودهٔ دسترسی شما نیست');
    const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
    if (!property) throw new HttpError(404, 'فایل ملکی پیدا نشد');
    if (!['active', 'reserved'].includes(property.status)) throw new HttpError(409, 'فقط فایل فعال یا رزروشده قابل تبدیل به فرصت است');
    const now = nowIso();
    const id = withTransaction(db, () => {
      const value = property.deal_type === 'rent'
        ? Number(property.deposit_irr || 0) + Number(property.monthly_rent_irr || 0) * 12
        : Number(property.price_irr || 0);
      const newId = Number(db.prepare(`
        INSERT INTO deals (code, title, customer_id, property_id, owner_staff_id, stage, status, value_irr, opened_at, expected_close_at, notes, created_at)
        VALUES (?, ?, ?, ?, ?, 'negotiation', 'open', ?, ?, ?, ?, ?)
      `).run(nextNumber(db, 'deals', 'DEMO-DEAL'), `فرصت ${customer.full_name} — ${property.title}`, customerId, propertyId, customer.owner_staff_id, value, now, new Date(Date.now() + 10 * DAY).toISOString(), body.notes ? String(body.notes) : 'فرصت نمایشی ایجادشده در پنل', now).lastInsertRowid);
      audit(user, 'deal.create', 'deal', newId, { customerId, propertyId, value });
      return newId;
    });
    return sendJson(res, 201, { ok: true, id });
  }

  // ---- visits
  if (r[0] === 'visits') {
    if (method === 'GET' && r.length === 1) {
      requireAnyPerm(user, ['visits.view_all', 'visits.view_team', 'visits.view_own']);
      const sc = visitsScope(user, 'v');
      const where = [sc.sql];
      const params = [...sc.params];
      const status = q.get('status');
      if (status) { where.push('v.status = ?'); params.push(status); }
      const customerId = q.get('customer_id');
      if (customerId) { where.push('v.customer_id = ?'); params.push(Number(customerId)); }
      const staffId = q.get('staff_id');
      if (staffId) { where.push('v.staff_id = ?'); params.push(Number(staffId)); }
      const from = q.get('from');
      if (from) { where.push('v.start_at >= ?'); params.push(from); }
      const to = q.get('to');
      if (to) { where.push('v.start_at < ?'); params.push(to); }
      const rows = db.prepare(`
        SELECT v.*, cu.full_name AS customer_name, cu.phone AS customer_phone, p.title AS property_title, p.code AS property_code, p.region AS property_region,
               s.full_name AS staff_name, cr.full_name AS created_by_name
        FROM visits v JOIN customers cu ON cu.id = v.customer_id JOIN properties p ON p.id = v.property_id
        JOIN staff s ON s.id = v.staff_id LEFT JOIN staff cr ON cr.id = v.created_by
        WHERE ${where.join(' AND ')} ORDER BY v.start_at DESC LIMIT 300
      `).all(...params);
      const counts = db.prepare(`SELECT v.status, COUNT(*) AS count FROM visits v WHERE ${sc.sql} GROUP BY v.status`).all(...sc.params);
      const staff = hasPerm(user, 'visits.view_all') || hasPerm(user, 'visits.view_team')
        ? db.prepare(`
            SELECT s.id, s.full_name, s.role FROM staff s WHERE s.is_active = 1 AND (
              ? = 1 OR s.id = ? OR s.supervisor_id = ?
            ) ORDER BY s.full_name
          `)
          .all(hasPerm(user, 'visits.view_all') ? 1 : 0, user.id, user.id)
        : [{ id: user.id, full_name: user.full_name, role: user.role }];
      return sendJson(res, 200, { items: rows, counts, staff, today: dayBounds() });
    }

    if (method === 'POST' && r.length === 1) {
      requirePerm(user, 'visits.manage');
      const body = await readJson(req);
      const customerId = toInt(body.customer_id, 'مشتری');
      const propertyId = toInt(body.property_id, 'فایل ملکی');
      const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
      if (!customer) throw new HttpError(404, 'مشتری پیدا نشد');
      if (!canUseSalesWorkspace(user) || !canViewCustomer(user, customer, db)) throw new HttpError(403, 'این مشتری در محدودهٔ دسترسی شما نیست');
      const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
      if (!property) throw new HttpError(404, 'فایل ملکی پیدا نشد');
      const start = new Date(body.start_at);
      if (Number.isNaN(start.getTime())) throw new HttpError(400, 'زمان شروع جلسه معتبر نیست');
      const duration = Math.min(Math.max(Number(body.duration_minutes) || 45, 15), 480);
      const end = new Date(start.getTime() + duration * 60000);
      let staffId = user.id;
      if (body.staff_id && Number(body.staff_id) !== user.id) {
        if (!hasPerm(user, 'visits.view_all') && !hasPerm(user, 'visits.view_team')) throw new HttpError(403, 'امکان تعیین مشاور دیگر برای شما وجود ندارد');
        if (!assignableStaff(user, db, Number(body.staff_id))) throw new HttpError(403, 'کارمند انتخاب‌شده قابل تخصیص نیست');
        staffId = Number(body.staff_id);
      }
      const conflict = db.prepare(`
        SELECT v.id, v.code, v.title, v.start_at, v.end_at FROM visits v
        WHERE v.staff_id = ? AND v.status IN ('scheduled', 'completed') AND NOT (v.end_at <= ? OR v.start_at >= ?)
      `).get(staffId, start.toISOString(), end.toISOString());
      if (conflict) throw new HttpError(409, `تداخل زمانی با جلسهٔ ${conflict.code} وجود دارد`);
      const now = nowIso();
      const id = withTransaction(db, () => {
        const newId = Number(db.prepare(`
          INSERT INTO visits (code, title, customer_id, property_id, staff_id, start_at, end_at, location, status, notes, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)
        `).run(nextNumber(db, 'visits', 'DEMO-VIS'), String(body.title || `بازدید ${property.title}`).trim(), customerId, propertyId, staffId, start.toISOString(), end.toISOString(), String(body.location || `بازدید میدانی — ${property.region}`), body.notes ? String(body.notes) : null, user.id, now).lastInsertRowid);
        db.prepare('INSERT INTO activities (customer_id, property_id, staff_id, type, title, body, happened_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(customerId, propertyId, user.id, 'meeting', 'زمان‌بندی جلسه/بازدید', `جلسهٔ نمایشی برای ${new Intl.DateTimeFormat('fa-IR', { dateStyle: 'medium', timeStyle: 'short' }).format(start)} ثبت شد.`, now);
        audit(user, 'visit.create', 'visit', newId, { customerId, propertyId, staffId, start: start.toISOString() });
        return newId;
      });
      return sendJson(res, 201, { ok: true, id });
    }

    if (r.length === 2 && method === 'PATCH') {
      requirePerm(user, 'visits.manage');
      const visitId = toInt(r[1]);
      const visit = db.prepare('SELECT * FROM visits WHERE id = ?').get(visitId);
      if (!visit) throw new HttpError(404, 'جلسه پیدا نشد');
      if (!canManageVisit(user, visit)) throw new HttpError(403, 'امکان تغییر این جلسه برای شما وجود ندارد');
      const body = await readJson(req);
      let start = new Date(visit.start_at);
      let end = new Date(visit.end_at);
      if (body.start_at !== undefined || body.duration_minutes !== undefined) {
        const s = new Date(body.start_at || visit.start_at);
        if (Number.isNaN(s.getTime())) throw new HttpError(400, 'زمان شروع معتبر نیست');
        const dur = body.duration_minutes !== undefined ? Math.min(Math.max(Number(body.duration_minutes) || 45, 15), 480) : Math.round((end.getTime() - start.getTime()) / 60000);
        start = s;
        end = new Date(s.getTime() + dur * 60000);
        const conflict = db.prepare(`
          SELECT id, code FROM visits WHERE staff_id = ? AND id != ? AND status IN ('scheduled', 'completed') AND NOT (end_at <= ? OR start_at >= ?)
        `).get(visit.staff_id, visitId, start.toISOString(), end.toISOString());
        if (conflict) throw new HttpError(409, `تداخل زمانی با جلسهٔ ${conflict.code} وجود دارد`);
      }
      const status = body.status !== undefined ? body.status : visit.status;
      if (!['scheduled', 'completed', 'cancelled', 'no_show'].includes(status)) throw new HttpError(400, 'وضعیت جلسه معتبر نیست');
      withTransaction(db, () => {
        db.prepare(`
          UPDATE visits SET title = ?, start_at = ?, end_at = ?, location = ?, status = ?, result = ?, notes = ? WHERE id = ?
        `).run(
          body.title !== undefined ? String(body.title).trim() : visit.title, start.toISOString(), end.toISOString(),
          body.location !== undefined ? String(body.location).trim() : visit.location, status,
          body.result !== undefined ? (body.result ? String(body.result) : null) : visit.result,
          body.notes !== undefined ? (body.notes ? String(body.notes) : null) : visit.notes, visitId,
        );
        if (status === 'completed' && visit.status !== 'completed') {
          db.prepare('INSERT INTO activities (customer_id, property_id, staff_id, type, title, body, happened_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(visit.customer_id, visit.property_id, user.id, 'visit_note', 'بازدید انجام شد', body.result ? String(body.result) : 'بازدید نمایشی تکمیل شد.', nowIso());
        }
        audit(user, 'visit.update', 'visit', visitId, { from: visit.status, to: status });
      });
      return sendJson(res, 200, { ok: true, status });
    }
  }

  // ---- tasks
  if (r[0] === 'tasks') {
    if (method === 'GET' && r.length === 1) {
      requireAnyPerm(user, ['tasks.view_all', 'tasks.view_team', 'tasks.view_own']);
      const sc = tasksScope(user, 't');
      const where = [sc.sql];
      const params = [...sc.params];
      const status = q.get('status');
      if (status) { where.push('t.status = ?'); params.push(status); }
      if (q.get('overdue') === '1') { where.push("t.status != 'done' AND t.due_at < ?"); params.push(nowIso()); }
      if (q.get('category')) { where.push('t.category = ?'); params.push(q.get('category')); }
      if (q.get('assignee_id')) { where.push('t.assignee_id = ?'); params.push(Number(q.get('assignee_id'))); }
      if (q.get('customer_id')) { where.push('t.customer_id = ?'); params.push(Number(q.get('customer_id'))); }
      const keyword = String(q.get('q') || '').trim();
      if (keyword) { where.push('(t.title LIKE ? OR t.code LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`); }
      const rows = db.prepare(`
        SELECT t.*, cu.full_name AS customer_name, s.full_name AS assignee_name, cr.full_name AS creator_name, p.title AS property_title,
               CASE WHEN t.status != 'done' AND t.due_at < ? THEN 1 ELSE 0 END AS is_overdue
        FROM tasks t LEFT JOIN customers cu ON cu.id = t.customer_id LEFT JOIN staff s ON s.id = t.assignee_id
        LEFT JOIN staff cr ON cr.id = t.created_by LEFT JOIN properties p ON p.id = t.property_id
        WHERE ${where.join(' AND ')} ORDER BY CASE WHEN t.status = 'done' THEN 1 ELSE 0 END, t.due_at ASC LIMIT 300
      `).all(nowIso(), ...params);
      const counts = db.prepare(`
        SELECT
          SUM(CASE WHEN t.status != 'done' AND t.due_at < ? THEN 1 ELSE 0 END) AS overdue,
          SUM(CASE WHEN t.status = 'open' THEN 1 ELSE 0 END) AS open,
          SUM(CASE WHEN t.status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
          SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) AS done
        FROM tasks t WHERE ${sc.sql}
      `).get(nowIso(), ...sc.params);
      return sendJson(res, 200, { items: rows, counts });
    }

    if (method === 'POST' && r.length === 1) {
      requirePerm(user, 'tasks.manage');
      const body = await readJson(req);
      const title = String(body.title || '').trim();
      if (!title) throw new HttpError(400, 'عنوان وظیفه الزامی است');
      const due = new Date(body.due_at);
      if (Number.isNaN(due.getTime())) throw new HttpError(400, 'زمان سررسید معتبر نیست');
      let assigneeId = user.id;
      if (body.assignee_id && Number(body.assignee_id) !== user.id) {
        const canAssign = (hasPerm(user, 'tasks.view_all') || hasPerm(user, 'tasks.view_team')) && assignableStaff(user, db, Number(body.assignee_id));
        if (!canAssign) throw new HttpError(403, 'امکان تخصیص وظیفه به این کارمند وجود ندارد');
        assigneeId = Number(body.assignee_id);
      }
      let customerId = null;
      if (body.customer_id) {
        customerId = toInt(body.customer_id, 'مشتری');
        const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
        if (!customer) throw new HttpError(404, 'مشتری پیدا نشد');
        if (canUseSalesWorkspace(user) && !canViewCustomer(user, customer, db)) throw new HttpError(403, 'این مشتری در محدودهٔ دسترسی شما نیست');
      }
      const now = nowIso();
      const id = withTransaction(db, () => {
        const newId = Number(db.prepare(`
          INSERT INTO tasks (code, title, description, customer_id, property_id, assignee_id, created_by, due_at, priority, status, category, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
        `).run(nextNumber(db, 'tasks', 'DEMO-TSK'), title, body.description ? String(body.description) : null, customerId,
          body.property_id ? Number(body.property_id) : null, assigneeId, user.id, due.toISOString(),
          ['low', 'medium', 'high', 'urgent'].includes(body.priority) ? body.priority : 'medium',
          ['followup', 'finance_referral', 'meeting', 'admin', 'documents'].includes(body.category) ? body.category : 'followup', now).lastInsertRowid);
        audit(user, 'task.create', 'task', newId, { assigneeId, customerId });
        return newId;
      });
      return sendJson(res, 201, { ok: true, id });
    }

    if (r.length === 2 && method === 'PATCH') {
      requirePerm(user, 'tasks.manage');
      const taskId = toInt(r[1]);
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (!task) throw new HttpError(404, 'وظیفه پیدا نشد');
      if (!canManageTask(user, task)) throw new HttpError(403, 'امکان تغییر این وظیفه برای شما وجود ندارد');
      const body = await readJson(req);
      const status = body.status !== undefined ? body.status : task.status;
      if (!['open', 'in_progress', 'done'].includes(status)) throw new HttpError(400, 'وضعیت وظیفه معتبر نیست');
      const priority = body.priority !== undefined ? body.priority : task.priority;
      if (!['low', 'medium', 'high', 'urgent'].includes(priority)) throw new HttpError(400, 'اولویت معتبر نیست');
      const now = nowIso();
      withTransaction(db, () => {
        db.prepare('UPDATE tasks SET status = ?, priority = ?, description = ?, completed_at = ? WHERE id = ?')
          .run(status, priority, body.description !== undefined ? (body.description ? String(body.description) : null) : task.description,
            status === 'done' ? (task.completed_at || now) : null, taskId);
        audit(user, 'task.update', 'task', taskId, { from: task.status, to: status });
      });
      return sendJson(res, 200, { ok: true, status });
    }
  }

  // ---- staff
  if (r[0] === 'staff') {
    requirePerm(user, 'staff.view');
    if (method === 'GET' && r.length === 1) {
      const rows = db.prepare(`
        SELECT s.id, s.code, s.username, s.full_name, s.role, s.title, s.unit_id, s.supervisor_id, s.phone, s.email, s.hire_date,
               s.is_active, s.employment_status, u.name AS unit_name, sup.full_name AS supervisor_name
        FROM staff s LEFT JOIN units u ON u.id = s.unit_id LEFT JOIN staff sup ON sup.id = s.supervisor_id ORDER BY s.unit_id, s.id
      `).all();
      const units = db.prepare('SELECT * FROM units ORDER BY id').all();
      return sendJson(res, 200, {
        staff: rows.map((s) => ({ ...s, role_meta: ROLE_META[s.role] || { label: s.role, color: '#6B7C8C' } })),
        units, can_manage: hasPerm(user, 'staff.manage'),
      });
    }
    if (method === 'PATCH' && r.length === 2) {
      requirePerm(user, 'staff.manage');
      const staffId = toInt(r[1]);
      const target = db.prepare('SELECT * FROM staff WHERE id = ?').get(staffId);
      if (!target) throw new HttpError(404, 'کارمند پیدا نشد');
      const body = await readJson(req);
      if (body.is_active !== undefined) {
        if (target.id === user.id && !body.is_active) throw new HttpError(400, 'امکان غیرفعال‌سازی حساب خودتان وجود ندارد');
        withTransaction(db, () => {
          db.prepare('UPDATE staff SET is_active = ?, employment_status = ? WHERE id = ?').run(body.is_active ? 1 : 0, body.is_active ? 'active' : 'inactive', staffId);
          if (!body.is_active) db.prepare('DELETE FROM sessions WHERE staff_id = ?').run(staffId);
          audit(user, 'staff.status', 'staff', staffId, { is_active: Boolean(body.is_active) });
        });
      }
      return sendJson(res, 200, { ok: true });
    }
  }

  // ---- finance
  if (r[0] === 'finance') {
    if (r[1] === 'summary' && method === 'GET') {
      requireAnyPerm(user, ['finance.view', 'contracts.view']);
      return sendJson(res, 200, { ...financeSummary(), can_pay: hasPerm(user, 'commissions.pay'), can_manage_contracts: hasPerm(user, 'contracts.manage') });
    }

    if (r[1] === 'deals' && method === 'GET' && r.length === 2) {
      requirePerm(user, 'contracts.manage');
      const rows = db.prepare(`
        SELECT d.id, d.code, d.title, d.stage, d.status, d.value_irr, d.opened_at,
               cu.full_name AS customer_name, p.title AS property_title, p.code AS property_code,
               p.deal_type, p.price_irr, p.deposit_irr, p.monthly_rent_irr, s.full_name AS owner_name
        FROM deals d JOIN customers cu ON cu.id = d.customer_id JOIN properties p ON p.id = d.property_id
        LEFT JOIN staff s ON s.id = d.owner_staff_id
        LEFT JOIN contracts ctr ON ctr.deal_id = d.id
        WHERE ctr.id IS NULL AND d.status IN ('open', 'won') ORDER BY d.created_at DESC
      `).all();
      return sendJson(res, 200, { items: rows });
    }

    if (r[1] === 'contracts') {
      if (method === 'GET' && r.length === 2) {
        requireAnyPerm(user, ['contracts.view', 'finance.view']);
        const where = [];
        const params = [];
        if (q.get('status')) { where.push('ctr.status = ?'); params.push(q.get('status')); }
        if (q.get('contract_type')) { where.push('ctr.contract_type = ?'); params.push(q.get('contract_type')); }
        const keyword = String(q.get('q') || '').trim();
        if (keyword) {
          where.push('(ctr.code LIKE ? OR cu.full_name LIKE ? OR p.title LIKE ?)');
          params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`);
        }
        const rows = db.prepare(`
          SELECT ctr.*, cu.full_name AS customer_name, p.title AS property_title, p.code AS property_code, d.code AS deal_code,
                 cb.full_name AS created_by_name, ab.full_name AS approved_by_name,
                 (SELECT COUNT(*) FROM commissions cm WHERE cm.contract_id = ctr.id) AS commission_count,
                 (SELECT COUNT(*) FROM commissions cm WHERE cm.contract_id = ctr.id AND cm.status = 'pending') AS pending_commission_count,
                 (SELECT COALESCE(SUM(cm.amount_irr), 0) FROM commissions cm WHERE cm.contract_id = ctr.id) AS commission_total_irr
          FROM contracts ctr JOIN customers cu ON cu.id = ctr.customer_id JOIN properties p ON p.id = ctr.property_id
          LEFT JOIN deals d ON d.id = ctr.deal_id LEFT JOIN staff cb ON cb.id = ctr.created_by LEFT JOIN staff ab ON ab.id = ctr.approved_by
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ctr.created_at DESC
        `).all(...params);
        return sendJson(res, 200, {
          items: rows.map((row) => {
            const preview = commissionTotalFor(row);
            return { ...row, commission_preview: preview, commission_split_preview: splitCommission(preview.total, row.commission_split) };
          }),
          can_manage: hasPerm(user, 'contracts.manage'),
        });
      }

      if (method === 'POST' && r.length === 2) {
        requirePerm(user, 'contracts.manage');
        const body = await readJson(req);
        const dealId = toInt(body.deal_id, 'معامله');
        const deal = db.prepare('SELECT d.*, p.deal_type, p.price_irr, p.deposit_irr, p.monthly_rent_irr FROM deals d JOIN properties p ON p.id = d.property_id WHERE d.id = ?').get(dealId);
        if (!deal) throw new HttpError(404, 'معامله پیدا نشد');
        if (deal.status !== 'open' && deal.status !== 'won') throw new HttpError(409, 'برای این معامله امکان ثبت قرارداد وجود ندارد');
        const existing = db.prepare('SELECT id FROM contracts WHERE deal_id = ?').get(dealId);
        if (existing) throw new HttpError(409, 'برای این معامله قبلاً قرارداد ثبت شده است');
        const contractType = deal.deal_type === 'rent' ? 'rent' : 'sale';
        const settingsRows = db.prepare("SELECT key, value FROM app_settings WHERE key IN ('commission.sale_bps','commission.rent_bps','commission.split')").all();
        const settings = Object.fromEntries(settingsRows.map((x) => [x.key, x.value]));
        const saleBps = body.commission_sale_bps !== undefined ? Number(body.commission_sale_bps) : Number(settings['commission.sale_bps'] || 50);
        const rentBps = body.commission_rent_bps !== undefined ? Number(body.commission_rent_bps) : Number(settings['commission.rent_bps'] || 5000);
        if (!Number.isFinite(saleBps) || saleBps < 0 || saleBps > 10000 || !Number.isFinite(rentBps) || rentBps < 0 || rentBps > 10000) {
          throw new HttpError(400, 'نرخ کمیسیون معتبر نیست');
        }
        const splitJson = body.commission_split ? JSON.stringify({
          advisor: Number(body.commission_split.advisor ?? 60),
          supervisor: Number(body.commission_split.supervisor ?? 25),
          contract_manager: Number(body.commission_split.contract_manager ?? 15),
        }) : (settings['commission.split'] || '{"advisor":60,"supervisor":25,"contract_manager":15}');
        const deposit = contractType === 'rent' ? (body.deposit_irr !== undefined ? money(body.deposit_irr, 'ودیعه') : deal.deposit_irr) : 0;
        const monthly = contractType === 'rent' ? (body.monthly_rent_irr !== undefined ? money(body.monthly_rent_irr, 'اجارهٔ ماهانه') : deal.monthly_rent_irr) : 0;
        if (contractType === 'rent' && !monthly) throw new HttpError(400, 'اجارهٔ ماهانه برای قرارداد اجاره الزامی است');
        const total = contractType === 'rent'
          ? (body.total_amount_irr !== undefined && body.total_amount_irr !== null ? money(body.total_amount_irr, 'مبلغ کل') : Number(deposit || 0) + Number(monthly || 0) * 12)
          : (body.total_amount_irr !== undefined && body.total_amount_irr !== null ? money(body.total_amount_irr, 'مبلغ کل') : deal.price_irr);
        if (!total) throw new HttpError(400, 'مبلغ کل قرارداد الزامی است');
        const startDate = body.start_date ? String(body.start_date) : nowIso().slice(0, 10);
        const endDate = body.end_date ? String(body.end_date) : (contractType === 'rent' ? new Date(new Date(startDate).getTime() + 365 * DAY).toISOString().slice(0, 10) : new Date(new Date(startDate).getTime() + 30 * DAY).toISOString().slice(0, 10));
        const now = nowIso();
        const id = withTransaction(db, () => {
          const newId = Number(db.prepare(`
            INSERT INTO contracts (code, deal_id, customer_id, property_id, contract_type, total_amount_irr, deposit_irr, monthly_rent_irr,
              start_date, end_date, status, commission_sale_bps, commission_rent_bps, commission_split, created_by, notes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?, ?, ?, ?)
          `).run(nextNumber(db, 'contracts', 'DEMO-CTR'), dealId, deal.customer_id, deal.property_id, contractType, total, deposit || 0, monthly || 0,
            startDate, endDate, saleBps, rentBps, splitJson, user.id, body.notes ? String(body.notes) : null, now).lastInsertRowid);
          audit(user, 'contract.create', 'contract', newId, { dealId, contractType, total });
          return newId;
        });
        return sendJson(res, 201, { ok: true, id, status: 'pending_approval' });
      }

      if (r.length === 4 && r[3] === 'approve' && method === 'POST') {
        requirePerm(user, 'contracts.manage');
        const contractId = toInt(r[2], 'قرارداد');
        const result = withTransaction(db, () => approveContract(db, contractId, user.id, nowIso()));
        if (result.error === 'not_found') throw new HttpError(404, 'قرارداد پیدا نشد');
        if (result.error) throw new HttpError(409, 'این قرارداد در وضعیت در انتظار تأیید نیست');
        return sendJson(res, 200, { ok: true, commissions: result.commissions });
      }

      if (method === 'GET' && r.length === 3) {
        requireAnyPerm(user, ['contracts.view', 'finance.view']);
        const contractId = toInt(r[2], 'قرارداد');
        const contract = db.prepare(`
          SELECT ctr.*, cu.full_name AS customer_name, p.title AS property_title, p.code AS property_code, d.code AS deal_code,
                 cb.full_name AS created_by_name, ab.full_name AS approved_by_name
          FROM contracts ctr JOIN customers cu ON cu.id = ctr.customer_id JOIN properties p ON p.id = ctr.property_id
          LEFT JOIN deals d ON d.id = ctr.deal_id LEFT JOIN staff cb ON cb.id = ctr.created_by LEFT JOIN staff ab ON ab.id = ctr.approved_by
          WHERE ctr.id = ?
        `).get(contractId);
        if (!contract) throw new HttpError(404, 'قرارداد پیدا نشد');
        const commissions = db.prepare('SELECT cm.*, s.full_name AS staff_name FROM commissions cm JOIN staff s ON s.id = cm.staff_id WHERE cm.contract_id = ? ORDER BY cm.id').all(contractId);
        const settlements = db.prepare('SELECT st.*, s.full_name AS staff_name FROM settlements st JOIN staff s ON s.id = st.staff_id WHERE st.contract_id = ? ORDER BY st.id DESC').all(contractId);
        const ledger = db.prepare('SELECT * FROM ledger_entries WHERE contract_id = ? ORDER BY id DESC').all(contractId);
        return sendJson(res, 200, { contract: { ...contract, commission_preview: commissionTotalFor(contract) }, commissions, settlements, ledger });
      }
    }

    if (r[1] === 'commissions') {
      if (method === 'GET' && r.length === 2) {
        requireAnyPerm(user, ['finance.view', 'contracts.view']);
        const where = [];
        const params = [];
        if (q.get('status')) { where.push('cm.status = ?'); params.push(q.get('status')); }
        if (q.get('contract_id')) { where.push('cm.contract_id = ?'); params.push(Number(q.get('contract_id'))); }
        const rows = db.prepare(`
          SELECT cm.*, s.full_name AS staff_name, s.role AS staff_role, ctr.code AS contract_code, ctr.contract_type
          FROM commissions cm JOIN staff s ON s.id = cm.staff_id JOIN contracts ctr ON ctr.id = cm.contract_id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY CASE cm.status WHEN 'pending' THEN 0 ELSE 1 END, cm.id DESC
        `).all(...params);
        const totals = db.prepare('SELECT status, COUNT(*) AS count, COALESCE(SUM(amount_irr), 0) AS total FROM commissions GROUP BY status').all();
        return sendJson(res, 200, { items: rows, totals, can_pay: hasPerm(user, 'commissions.pay') });
      }
      if (r.length === 4 && r[3] === 'pay' && method === 'POST') {
        requirePerm(user, 'commissions.pay');
        const commissionId = toInt(r[2], 'کمیسیون');
        const result = withTransaction(db, () => payCommission(db, commissionId, user.id, nowIso()));
        if (result.error === 'not_found') throw new HttpError(404, 'کمیسیون پیدا نشد');
        if (result.error === 'already_paid') throw new HttpError(409, 'این کمیسیون قبلاً پرداخت شده است');
        return sendJson(res, 200, { ok: true, settlement_id: result.settlementId, reference: result.reference, simulated: true });
      }
    }

    if (r[1] === 'settlements' && method === 'GET') {
      requireAnyPerm(user, ['finance.view', 'contracts.view']);
      const rows = db.prepare(`
        SELECT st.*, s.full_name AS staff_name, ctr.code AS contract_code
        FROM settlements st JOIN staff s ON s.id = st.staff_id JOIN contracts ctr ON ctr.id = st.contract_id ORDER BY st.id DESC LIMIT 200
      `).all();
      return sendJson(res, 200, { items: rows });
    }

    if (r[1] === 'ledger' && method === 'GET') {
      requireAnyPerm(user, ['finance.view', 'contracts.view']);
      const where = [];
      const params = [];
      if (q.get('kind')) { where.push('l.kind = ?'); params.push(q.get('kind')); }
      if (q.get('direction')) { where.push('l.direction = ?'); params.push(q.get('direction')); }
      const rows = db.prepare(`
        SELECT l.*, ctr.code AS contract_code, s.full_name AS created_by_name
        FROM ledger_entries l LEFT JOIN contracts ctr ON ctr.id = l.contract_id LEFT JOIN staff s ON s.id = l.created_by
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.entry_date DESC, l.id DESC LIMIT 300
      `).all(...params);
      return sendJson(res, 200, { items: rows });
    }

    if (r[1] === 'outbox' && method === 'GET') {
      requirePerm(user, 'outbox.view');
      const rows = db.prepare('SELECT o.* FROM outbox o ORDER BY o.id DESC LIMIT 200').all();
      return sendJson(res, 200, { items: rows });
    }
  }

  // ---- outbox (top-level alias)
  if (r[0] === 'outbox' && method === 'GET' && r.length === 1) {
    requirePerm(user, 'outbox.view');
    const rows = db.prepare('SELECT o.* FROM outbox o ORDER BY o.id DESC LIMIT 200').all();
    const channels = db.prepare('SELECT channel, status, COUNT(*) AS count FROM outbox GROUP BY channel, status').all();
    return sendJson(res, 200, { items: rows, channels });
  }

  // ---- reports
  if (r[0] === 'reports' && method === 'GET') {
    requireAnyPerm(user, ['reports.view_all', 'reports.view_team', 'reports.finance', 'customers.view_own']);
    return sendJson(res, 200, reportsPayload(user, q.get('days')));
  }

  // ---- assistant
  if (r[0] === 'assistant') {
    if (method === 'GET' && r.length === 1) {
      requirePerm(user, 'assistant.use');
      const chips = [];
      if (canUseSalesWorkspace(user)) chips.push('وظایف معوق من چیست؟', 'بازدیدهای امروز را بگو', 'وضعیت مشتریان فعال چگونه است؟', 'خلاصهٔ فایل‌های موجود');
      if (hasPerm(user, 'reports.view_all') || hasPerm(user, 'reports.view_team') || hasPerm(user, 'customers.view_own')) chips.push('عملکرد ۳۰ روز اخیر');
      if (hasPerm(user, 'finance.view') || hasPerm(user, 'reports.finance')) chips.push('خلاصهٔ مالی نمایشی');
      return sendJson(res, 200, { chips, engine: 'local-rules-demo', note: 'دستیار محلی و قطعی؛ هیچ مدل بیرونی یا سرویس خارجی فراخوانی نمی‌شود.' });
    }
    if (method === 'POST' && r[1] === 'query') {
      requirePerm(user, 'assistant.use');
      const body = await readJson(req);
      const result = assistantQuery(user, body.message);
      audit(user, 'assistant.query', 'assistant', null, { intent: result.intent, length: String(body.message || '').length });
      return sendJson(res, 200, result);
    }
  }

  // ---- automation
  if (r[0] === 'automation') {
    if (method === 'GET' && r.length === 1) {
      requirePerm(user, 'assistant.use');
      const jobs = [
        { key: 'overdue_tasks', title: 'یادآور وظایف معوق', description: 'برای هر وظیفهٔ سررسیدگذشته یک پیام شبیه‌سازی‌شده در صندوق خروجی ثبت می‌کند.' },
        { key: 'today_visits', title: 'یادآور جلسات امروز', description: 'برای جلسات زمان‌بندی‌شدهٔ امروز پیامک شبیه‌سازی‌شده ثبت می‌کند.' },
        { key: 'expiring_properties', title: 'فایل‌های نزدیک انقضا', description: 'فایل‌های فعال با اعتبار کمتر از ۷ روز را به مشاور مسئول یادآوری می‌کند.' },
        { key: 'stalled_deals', title: 'فرصت‌های راکد', description: 'فرصت‌های باز بیش از ۱۴ روز را برای پیگیری علامت‌گذاری می‌کند.' },
      ];
      const canRun = hasPerm(user, 'reports.view_all') || hasPerm(user, 'tasks.view_all') || hasPerm(user, 'finance.view') || hasPerm(user, 'settings.manage');
      return sendJson(res, 200, { jobs, can_run: canRun, note: 'همهٔ خروجی‌ها در صندوق خروجی با وضعیت «شبیه‌سازی‌شده» ثبت می‌شوند و هیچ پیامی ارسال نمی‌شود.' });
    }
    if (method === 'POST' && r[1] === 'run') {
      const canRun = hasPerm(user, 'reports.view_all') || hasPerm(user, 'tasks.view_all') || hasPerm(user, 'finance.view') || hasPerm(user, 'settings.manage');
      if (!canRun) throw new HttpError(403, 'اجرای خودکارسازی فقط برای مدیران فروش، مدیر مجموعه، مالی و مدیر سامانه فعال است');
      const body = await readJson(req);
      const now = new Date();
      const nowIsoStr = now.toISOString();
      const [todayStart, todayEnd] = dayBounds(now);
      const result = { overdue_tasks: 0, today_visits: 0, expiring_properties: 0, stalled_deals: 0, simulated: true };
      withTransaction(db, () => {
        for (const t of db.prepare(`
          SELECT t.id, t.code, t.title, t.due_at, t.assignee_id, s.code AS staff_code, s.full_name AS staff_name
          FROM tasks t JOIN staff s ON s.id = t.assignee_id WHERE t.status != 'done' AND t.due_at < ?
        `).all(nowIsoStr)) {
          const id = pushOutbox({
            channel: 'telegram', recipient: `@${t.staff_code.toLowerCase()}`, template: 'یادآور وظیفهٔ معوق',
            body: `وظیفهٔ ${t.code} «${t.title}» از سررسید گذشته است. این یادآور شبیه‌سازی‌شده است و ارسال واقعی انجام نشد.`,
            related_type: 'task', related_id: t.id, dedupe_key: `automation:overdue-task:${t.id}:${t.due_at}`,
          });
          if (id) result.overdue_tasks += 1;
        }
        for (const v of db.prepare(`
          SELECT v.id, v.code, v.title, v.start_at, cu.phone, cu.full_name AS customer_name
          FROM visits v JOIN customers cu ON cu.id = v.customer_id
          WHERE v.status = 'scheduled' AND v.start_at >= ? AND v.start_at < ?
        `).all(todayStart, todayEnd)) {
          const id = pushOutbox({
            channel: 'sms', recipient: v.phone || 'DEMO-PHONE-0000', template: 'یادآور جلسهٔ امروز',
            body: `${v.customer_name} عزیز، یادآور جلسهٔ نمایشی «${v.title}» امروز. این پیامک شبیه‌سازی‌شده است و ارسال واقعی انجام نشد.`,
            related_type: 'visit', related_id: v.id, dedupe_key: `automation:visit-today:${v.id}:${todayStart.slice(0, 10)}`,
          });
          if (id) result.today_visits += 1;
        }
        const soon = new Date(now.getTime() + 7 * DAY).toISOString();
        for (const p of db.prepare(`
          SELECT p.id, p.code, p.title, p.valid_until, p.assigned_staff_id, s.code AS staff_code
          FROM properties p JOIN staff s ON s.id = p.assigned_staff_id
          WHERE p.status = 'active' AND p.valid_until >= ? AND p.valid_until <= ?
        `).all(nowIsoStr, soon)) {
          const id = pushOutbox({
            channel: 'telegram', recipient: `@${p.staff_code.toLowerCase()}`, template: 'یادآور انقضای فایل',
            body: `اعتبار فایل ${p.code} «${p.title}» به‌زودی تمام می‌شود. این یادآور شبیه‌سازی‌شده است.`,
            related_type: 'property', related_id: p.id, dedupe_key: `automation:expiring-property:${p.id}:${p.valid_until}`,
          });
          if (id) result.expiring_properties += 1;
        }
        for (const d of db.prepare(`
          SELECT d.id, d.code, d.title, d.opened_at, s.code AS staff_code
          FROM deals d JOIN staff s ON s.id = d.owner_staff_id
          WHERE d.status = 'open' AND d.opened_at < ?
        `).all(new Date(now.getTime() - 14 * DAY).toISOString())) {
          const id = pushOutbox({
            channel: 'telegram', recipient: `@${d.staff_code.toLowerCase()}`, template: 'فرصت راکد',
            body: `فرصت ${d.code} «${d.title}» بیش از ۱۴ روز باز مانده است؛ لطفاً وضعیت آن را به‌روزرسانی کنید. این پیام شبیه‌سازی‌شده است.`,
            related_type: 'deal', related_id: d.id, dedupe_key: `automation:stalled-deal:${d.id}:${d.opened_at}`,
          });
          if (id) result.stalled_deals += 1;
        }
        audit(user, 'automation.run', 'outbox', null, result);
      });
      result.created_total = result.overdue_tasks + result.today_visits + result.expiring_properties + result.stalled_deals;
      result.run_at = nowIsoStr;
      return sendJson(res, 200, result);
    }
  }

  // ---- search
  if (r[0] === 'search' && method === 'GET') {
    const keyword = String(q.get('q') || '').trim();
    if (keyword.length < 2) return sendJson(res, 200, { items: [] });
    const like = `%${keyword}%`;
    const items = [];
    if (canUseSalesWorkspace(user)) {
      const sc = customerScope(user, 'c');
      const rows = db.prepare(`SELECT c.id, c.code, c.full_name, c.phone, c.stage FROM customers c WHERE ${sc.sql} AND (c.full_name LIKE ? OR c.code LIKE ? OR c.phone LIKE ? OR COALESCE(c.company, '') LIKE ?) ORDER BY c.id LIMIT 5`).all(...sc.params, like, like, like, like);
      for (const row of rows) items.push({ type: 'customer', id: row.id, title: row.full_name, subtitle: `${row.code} — ${row.phone || ''}`, href: `#/customers/${row.id}` });
    }
    if (hasPerm(user, 'properties.view')) {
      const vis = propertyVisibility(user);
      const rows = db.prepare(`SELECT p.id, p.code, p.title, p.status FROM properties p WHERE ${vis.sql} AND (p.title LIKE ? OR p.code LIKE ? OR p.region LIKE ?) ORDER BY p.id LIMIT 5`).all(...vis.params, like, like, like);
      for (const row of rows) items.push({ type: 'property', id: row.id, title: row.title, subtitle: row.code, href: `#/properties?open=${row.id}` });
    }
    if (hasPerm(user, 'contracts.view') || hasPerm(user, 'finance.view')) {
      const rows = db.prepare("SELECT id, code, status, contract_type FROM contracts WHERE code LIKE ? OR notes LIKE ? ORDER BY id DESC LIMIT 5").all(like, like);
      for (const row of rows) items.push({ type: 'contract', id: row.id, title: row.code, subtitle: 'قرارداد', href: `#/finance?tab=contracts&q=${encodeURIComponent(row.code)}` });
    }
    if (hasPerm(user, 'staff.view')) {
      const rows = db.prepare("SELECT id, code, full_name, title FROM staff WHERE full_name LIKE ? OR code LIKE ? OR title LIKE ? ORDER BY id LIMIT 5").all(like, like, like);
      for (const row of rows) items.push({ type: 'staff', id: row.id, title: row.full_name, subtitle: row.title, href: `#/staff?q=${encodeURIComponent(row.full_name)}` });
    }
    return sendJson(res, 200, { items });
  }

  // ---- settings / demo reset
  if (r[0] === 'settings' && method === 'GET') {
    requireAnyPerm(user, ['settings.manage', 'audit.view']);
    const counts = {};
    for (const t of ['staff', 'customers', 'properties', 'activities', 'visits', 'tasks', 'deals', 'contracts', 'commissions', 'settlements', 'ledger_entries', 'outbox', 'audit_log', 'sessions']) {
      counts[t] = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${t}`).get().count);
    }
    const payload = {
      environment: environmentInfo(),
      settings: db.prepare('SELECT key, value, description FROM app_settings ORDER BY key').all(),
      matching_rules: db.prepare('SELECT * FROM matching_rules ORDER BY id DESC').all().map((x) => ({ ...x, weights: parseJson(x.weights, {}) })),
      pipeline_stages: db.prepare('SELECT * FROM pipeline_stages ORDER BY position').all(),
      counts,
      can_reset: hasPerm(user, 'settings.manage') && user.role === 'system_admin',
    };
    if (hasPerm(user, 'audit.view')) {
      payload.recent_audit = db.prepare(`
        SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at, s.full_name AS staff_name
        FROM audit_log a LEFT JOIN staff s ON s.id = a.staff_id ORDER BY a.id DESC LIMIT 40
      `).all();
    }
    return sendJson(res, 200, payload);
  }

  if (r[0] === 'demo' && r[1] === 'reset' && method === 'POST') {
    if (user.role !== 'system_admin' || !hasPerm(user, 'settings.manage')) throw new HttpError(403, 'بازنشانی محیط نمایشی فقط توسط مدیر سامانه امکان‌پذیر است');
    const body = await readJson(req);
    if (body.confirm !== 'RESET-DEMO') throw new HttpError(400, 'برای بازنشانی، عبارت تأیید RESET-DEMO را ارسال کنید');
    resetDatabase(db);
    return sendJson(res, 200, { ok: true, message: 'داده‌های ساختگی نمایشی به‌طور کامل پاک و از نو ساخته شدند. لطفاً دوباره وارد شوید.', require_login: true }, { 'Set-Cookie': clearCookie() });
  }

  throw new HttpError(404, 'مسیر موردنظر پیدا نشد');
}

// ---------------------------------------------------------------- static files

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const filePath = path.normalize(path.join(distDir, rel));
  if (!filePath.startsWith(distDir)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    if (rel !== '/index.html') {
      // SPA fallback
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        const data = fs.readFileSync(indexPath);
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
        res.end(data);
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const data = fs.readFileSync(filePath);
  const longCache = /\.[a-f0-9]{8,}\./i.test(path.basename(filePath));
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': longCache ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

const serveStaticFlag = process.argv.includes('--serve-static');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (error) {
      if (res.headersSent) return;
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, ...error.extra });
      } else {
        console.error('[api-error]', error);
        sendJson(res, 500, { error: 'خطای داخلی سرور نمایشی' });
      }
    }
    return;
  }
  if (serveStaticFlag && fs.existsSync(distDir)) {
    serveStatic(req, res, url);
    return;
  }
  sendJson(res, 404, { error: 'این سرور فقط API را ارائه می‌کند؛ رابط کاربری را با Vite باز کنید.' });
});

server.listen(PORT, HOST, () => {
  console.log(`[khan-villa] API server ready on http://${HOST}:${PORT} — DEMO ENVIRONMENT`);
});

export { handleApi, HttpError };
