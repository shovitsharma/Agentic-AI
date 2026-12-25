export const COMPLIANCE_FREQUENCIES = ['monthly', 'quarterly', 'half_yearly', 'annual', 'one_time'];

export const COMPLIANCE_FREQUENCY_LABELS = {
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  half_yearly: 'Half yearly',
  annual: 'Annual',
  one_time: 'Once a year',
};

export const COMPLIANCE_DUE_BASES = [
  'days_after_period_end',
  'day_after_period_month',
  'day_of_month',
  'fixed_date',
  'days_after_fy_start',
];

export const COMPLIANCE_DUE_BASE_LABELS = {
  days_after_period_end: 'A number of days after the period ends',
  day_after_period_month: 'A day of the month after the period ends',
  day_of_month: 'A day of the period end month',
  fixed_date: 'A fixed day and month',
  days_after_fy_start: 'A number of days after the financial year starts',
};

export const COMPLIANCE_RULE_FIELDS = [
  'name',
  'service',
  'frequency',
  'dueDateRule',
  'effectiveFrom',
  'effectiveTo',
  'sourceNote',
];

// Kept here (not in the deadline service) so the model can validate statuses
// without importing a module that imports the model back.
export const DEADLINE_STATUSES = ['upcoming', 'in_progress', 'awaiting_client', 'ready_for_review', 'completed'];

export const DEADLINE_STATUS_LABELS = {
  upcoming: 'Upcoming',
  in_progress: 'In Progress',
  awaiting_client: 'Awaiting Client',
  ready_for_review: 'Ready for Review',
  completed: 'Completed',
  overdue: 'Overdue',
};

export const DEADLINE_FILTER_STATUSES = [...DEADLINE_STATUSES, 'overdue'];

const text = (value, max) => String(value ?? '').trim().slice(0, max);

const int = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const daysInMonth = (year, monthIndex) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

const utc = (year, monthIndex, day) => new Date(Date.UTC(year, monthIndex, day));

const addDays = (date, days) => new Date(date.getTime() + days * 86_400_000);

const parseDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const sameDay = (a, b) => (!a && !b) ? true : Boolean(a && b && new Date(a).getTime() === new Date(b).getTime());

export const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Financial years run April to March, e.g. "2025-26" or "2025-2026".
export const parseFinancialYear = (financialYear) => {
  const match = /^(\d{4})\s*-\s*(\d{2,4})$/.exec(text(financialYear, 12));
  if (!match) return null;
  const startYear = Number(match[1]);
  if (!Number.isFinite(startYear) || startYear < 2000 || startYear > 2100) return null;
  return { start: utc(startYear, 3, 1), end: utc(startYear + 1, 2, 31) };
};

export const normalizeDueDateRule = (raw = {}, existing = {}) => {
  const input = raw && typeof raw === 'object' ? raw : {};
  const fallback = existing && typeof existing === 'object' ? existing : {};
  const basis = text(input.basis ?? fallback.basis ?? 'days_after_period_end', 40);
  if (!COMPLIANCE_DUE_BASES.includes(basis)) return { ok: false, error: `Unknown due-date rule: ${basis}` };

  const rule = { basis, day: null, month: null, monthsAfterPeriod: 1, offsetDays: 0 };

  if (basis === 'days_after_period_end' || basis === 'days_after_fy_start') {
    rule.offsetDays = clamp(int(input.offsetDays ?? fallback.offsetDays ?? 0, 0), -365, 730);
    return { ok: true, rule };
  }

  if (basis === 'day_after_period_month') {
    const monthsAfterPeriod = int(input.monthsAfterPeriod ?? fallback.monthsAfterPeriod ?? 1, 1);
    rule.monthsAfterPeriod = clamp(monthsAfterPeriod, 1, 6);
  }

  const day = int(input.day ?? fallback.day ?? NaN, NaN);
  if (!Number.isFinite(day) || day < 1 || day > 31) return { ok: false, error: 'Choose a day between 1 and 31 for this due-date rule.' };
  rule.day = day;

  if (basis === 'fixed_date') {
    const month = int(input.month ?? fallback.month ?? NaN, NaN);
    if (!Number.isFinite(month) || month < 1 || month > 12) return { ok: false, error: 'Choose a month between 1 and 12 for this due-date rule.' };
    rule.month = month;
  }

  return { ok: true, rule };
};

export const normalizeRuleInput = (input = {}, existing = {}) => {
  const name = text(input.name ?? existing.name, 120);
  if (!name) return { ok: false, error: 'Give the rule a name.' };

  const service = text(input.service ?? existing.service, 80);
  if (!service) return { ok: false, error: 'Choose the service this rule belongs to.' };

  const frequency = text(input.frequency ?? existing.frequency ?? 'monthly', 20);
  if (!COMPLIANCE_FREQUENCIES.includes(frequency)) return { ok: false, error: `Unknown frequency: ${frequency}` };

  const dueInput = input.dueDateRule && typeof input.dueDateRule === 'object' ? input.dueDateRule : (existing.dueDateRule || {});
  const parsedDue = normalizeDueDateRule(dueInput, existing.dueDateRule);
  if (!parsedDue.ok) return parsedDue;

  const effectiveFrom = parseDate(input.effectiveFrom ?? existing.effectiveFrom);
  const effectiveTo = parseDate(input.effectiveTo ?? existing.effectiveTo);
  if (effectiveFrom && effectiveTo && effectiveTo < effectiveFrom) {
    return { ok: false, error: 'The end date must be after the start date.' };
  }

  return {
    ok: true,
    rule: {
      name,
      service,
      frequency,
      dueDateRule: parsedDue.rule,
      effectiveFrom,
      effectiveTo,
      sourceNote: text(input.sourceNote ?? existing.sourceNote, 400),
    },
  };
};

// A snapshot keeps the exact wording a rule had before an edit, so the library stays auditable.
export const ruleSnapshot = (row, changedBy = null) => ({
  version: row.version ?? 1,
  name: row.name,
  service: row.service,
  frequency: row.frequency,
  dueDateRule: {
    basis: row.dueDateRule?.basis,
    day: row.dueDateRule?.day ?? null,
    month: row.dueDateRule?.month ?? null,
    monthsAfterPeriod: row.dueDateRule?.monthsAfterPeriod ?? 1,
    offsetDays: row.dueDateRule?.offsetDays ?? 0,
  },
  effectiveFrom: row.effectiveFrom || null,
  effectiveTo: row.effectiveTo || null,
  sourceNote: row.sourceNote || '',
  changedAt: new Date(),
  changedBy,
});

export const dueDateRuleKey = (rule) => JSON.stringify({
  basis: rule?.basis,
  day: rule?.day ?? null,
  month: rule?.month ?? null,
  monthsAfterPeriod: rule?.monthsAfterPeriod ?? 1,
  offsetDays: rule?.offsetDays ?? 0,
});

export const ruleChanged = (current, next) => {
  if (!current || !next) return true;
  if (current.name !== next.name) return true;
  if (current.service !== next.service) return true;
  if (current.frequency !== next.frequency) return true;
  if (dueDateRuleKey(current.dueDateRule) !== dueDateRuleKey(next.dueDateRule)) return true;
  if (!sameDay(current.effectiveFrom, next.effectiveFrom)) return true;
  if (!sameDay(current.effectiveTo, next.effectiveTo)) return true;
  if ((current.sourceNote || '') !== (next.sourceNote || '')) return true;
  return false;
};

// One reporting period per tick of the rule frequency, always inside the April–March year.
export const periodsForRule = (rule, financialYear) => {
  const year = parseFinancialYear(financialYear);
  if (!year) return [];
  const stepMonths = { monthly: 1, quarterly: 3, half_yearly: 6, annual: 12, one_time: 12 }[rule?.frequency] || 12;
  const periods = [];
  let cursor = year.start;
  let index = 0;
  while (cursor < year.end) {
    const start = cursor;
    const endMonthIndex = start.getUTCMonth() + stepMonths - 1;
    const end = utc(start.getUTCFullYear() + Math.floor(endMonthIndex / 12), endMonthIndex % 12, daysInMonth(start.getUTCFullYear() + Math.floor(endMonthIndex / 12), endMonthIndex % 12));
    const capped = end > year.end ? year.end : end;
    const label = stepMonths === 12
      ? `FY ${financialYear}`
      : (stepMonths === 1
        ? `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}`
        : `${MONTHS[start.getUTCMonth()].slice(0, 3)} ${start.getUTCFullYear()} – ${MONTHS[capped.getUTCMonth()].slice(0, 3)} ${capped.getUTCFullYear()}`);
    periods.push({ key: `${financialYear}:${index}`, index, start, end: capped, label });
    cursor = new Date(Date.UTC(capped.getUTCFullYear(), capped.getUTCMonth() + 1, 1));
    index += 1;
  }
  return periods;
};

export const ruleAppliesToPeriod = (rule, period) => {
  if (!rule || !period) return false;
  const from = parseDate(rule.effectiveFrom);
  const to = parseDate(rule.effectiveTo);
  // A rule only drives a period it was in force for the whole time, so a rule that
  // starts or ends mid-period never produces a deadline the firm did not agree to.
  if (from && period.start < from) return false;
  if (to && period.end > to) return false;
  return true;
};

export const dueDateForPeriod = (rule, period, financialYear) => {
  if (!rule?.dueDateRule || !period) return null;
  const { basis, day, month, monthsAfterPeriod, offsetDays } = rule.dueDateRule;

  if (basis === 'days_after_period_end') return addDays(period.end, offsetDays || 0);

  if (basis === 'days_after_fy_start') {
    const year = parseFinancialYear(financialYear);
    if (!year) return null;
    return addDays(year.start, offsetDays || 0);
  }

  if (basis === 'day_after_period_month') {
    const base = period.end;
    const total = base.getUTCMonth() + (monthsAfterPeriod || 1);
    const year = base.getUTCFullYear() + Math.floor(total / 12);
    const monthIndex = total % 12;
    return utc(year, monthIndex, clamp(day || 1, 1, daysInMonth(year, monthIndex)));
  }

  if (basis === 'day_of_month') {
    const base = period.end;
    const year = base.getUTCFullYear();
    const monthIndex = base.getUTCMonth();
    return utc(year, monthIndex, clamp(day || 1, 1, daysInMonth(year, monthIndex)));
  }

  if (basis === 'fixed_date') {
    const year = period.start.getUTCFullYear();
    let candidate = utc(year, (month || 1) - 1, clamp(day || 1, 1, daysInMonth(year, (month || 1) - 1)));
    if (candidate < period.start) candidate = utc(year + 1, (month || 1) - 1, clamp(day || 1, 1, daysInMonth(year + 1, (month || 1) - 1)));
    return candidate;
  }

  return null;
};

// Seeded rows are proposals: they arrive switched off with a source note so the firm
// can read and confirm them before anything is enforced. Nothing here is assumed universal.
export const SEED_RULES = [
  {
    name: 'GSTR-3B monthly return',
    service: 'GST Return',
    frequency: 'monthly',
    dueDateRule: { basis: 'day_after_period_month', day: 20, monthsAfterPeriod: 1 },
    sourceNote: 'CGST Rules, Rule 61(4): the monthly summary return is due by the 20th of the following month. Confirm the firm files monthly before activating.',
  },
  {
    name: 'GSTR-1 monthly statement',
    service: 'GST Return',
    frequency: 'monthly',
    dueDateRule: { basis: 'day_after_period_month', day: 11, monthsAfterPeriod: 1 },
    sourceNote: 'Section 37(1) CGST Act: the outward supplies statement is due by the 11th of the following month. Confirm turnover thresholds before activating.',
  },
  {
    name: 'GSTR-1 quarterly statement (QRMP)',
    service: 'GST Return',
    frequency: 'quarterly',
    dueDateRule: { basis: 'day_after_period_month', day: 13, monthsAfterPeriod: 1 },
    sourceNote: 'Rule 59(1) CGST Rules: QRMP filers submit quarterly outward supplies by the 13th of the month following the quarter.',
  },
  {
    name: 'GSTR-3B quarterly return (QRMP)',
    service: 'GST Return',
    frequency: 'quarterly',
    dueDateRule: { basis: 'day_after_period_month', day: 22, monthsAfterPeriod: 1 },
    sourceNote: 'Rule 61 CGST Rules: quarterly summary return for category 1 states is due by the 22nd of the month following the quarter.',
  },
  {
    name: 'CMP-08 composition return',
    service: 'GST Return',
    frequency: 'quarterly',
    dueDateRule: { basis: 'day_after_period_month', day: 18, monthsAfterPeriod: 1 },
    sourceNote: 'Section 10 CGST Act: composition scheme taxpayers pay tax and file form CMP-08 by the 18th of the month following the quarter.',
  },
  {
    name: 'TDS quarterly statement',
    service: 'Other',
    frequency: 'quarterly',
    dueDateRule: { basis: 'day_after_period_month', day: 31, monthsAfterPeriod: 1 },
    sourceNote: 'Income-tax rules: quarterly TDS/TCS statements are due by the 31st of the month following the quarter. Confirm which statements the firm files before activating.',
  },
  {
    name: 'Advance tax instalment',
    service: 'Other',
    frequency: 'quarterly',
    dueDateRule: { basis: 'day_of_month', day: 15 },
    sourceNote: 'Section 211 Income-tax Act: instalments are due on 15 June, 15 September, 15 December and 15 March. Confirm the firm charges advance tax before activating.',
  },
  {
    name: 'Income tax return filing',
    service: 'ITR Filing',
    frequency: 'annual',
    dueDateRule: { basis: 'fixed_date', day: 31, month: 7 },
    sourceNote: 'Income-tax Act: 31 July is the due date for individuals not subject to audit; audit and other cases have later dates. Confirm which case applies before activating.',
  },
  {
    name: 'Income tax return filing (Tax Audit)',
    service: 'ITR Filing',
    frequency: 'annual',
    dueDateRule: { basis: 'fixed_date', day: 31, month: 10 },
    sourceNote: 'Section 139(1) Income-tax Act: 31 October is the due date for corporate assesses and non-corporate entities required to get accounts audited.',
  },
];

export const DEFAULT_SERVICE_FILING_SCHEDULES = {
  'GST Return': {
    service: 'GST Return',
    defaultScheme: 'monthly',
    defaultGstr1Day: 11,
    defaultGstr3bDay: 20,
    schemes: [
      {
        key: 'monthly',
        label: 'Monthly Regular (GSTR-1 on 11th, GSTR-3B on 20th)',
        rules: ['GSTR-1 monthly statement', 'GSTR-3B monthly return'],
      },
      {
        key: 'quarterly_qrmp',
        label: 'Quarterly QRMP (GSTR-1 on 13th, GSTR-3B on 22nd)',
        rules: ['GSTR-1 quarterly statement (QRMP)', 'GSTR-3B quarterly return (QRMP)'],
      },
      {
        key: 'composition',
        label: 'Composition Scheme (CMP-08 on 18th quarterly)',
        rules: ['CMP-08 composition return'],
      },
    ],
  },
  'ITR Filing': {
    service: 'ITR Filing',
    defaultCategory: 'non_audit',
    categories: [
      {
        key: 'non_audit',
        label: 'Individual / Non-Audit (Due 31st July)',
        rules: ['Income tax return filing'],
      },
      {
        key: 'tax_audit',
        label: 'Tax Audit Sec 44AB (Due 31st October)',
        rules: ['Income tax return filing (Tax Audit)'],
      },
    ],
  },
  'GST Registration': {
    service: 'GST Registration',
    defaultDaysAhead: 10,
    isOneTime: true,
  },
  'Company Incorporation': {
    service: 'Company Incorporation',
    defaultDaysAhead: 14,
    isOneTime: true,
  },
  'Other': {
    service: 'Other',
    defaultDaysAhead: 14,
    isOneTime: true,
  },
};
