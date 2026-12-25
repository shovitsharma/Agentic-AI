import mongoose from 'mongoose';
import axios from 'axios';
import CallLog from '../models/CallLogs.js';
import { geminiGenerateText } from '../services/googleAi.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

// Owner-scoped problem audit over call_logs. Every problem row is stamped by
// the python agent at call end (call_logs.problems[]), so this controller only
// aggregates — it never re-reads transcripts.

const SEVERITIES = ['low', 'medium', 'high', 'critical'];

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// call_logs store owner as ObjectId or string depending on the writer.
const ownerMatch = (userId) => ({ $in: [userId, String(userId)] });

const parseDate = (value, endOfDay = false) => {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
    d.setUTCHours(23, 59, 59, 999);
  }
  return d;
};

// Owner + campaign/run + date scope, shared by the problem audit and the
// campaign summary. Deliberately does NOT require problems[] to exist, so the
// summary can also count calls that reported nothing.
const scopeFilter = (req) => {
  const { campaignId, batchCallId, from, to } = req.query;

  const match = { owner: ownerMatch(req.user._id) };

  if (campaignId && mongoose.Types.ObjectId.isValid(campaignId)) {
    // Campaign ids are stored as strings by the python writer.
    match.campaign_id = { $in: [String(campaignId), campaignId] };
  }
  if (batchCallId && mongoose.Types.ObjectId.isValid(batchCallId)) {
    match.batch_call_id = { $in: [String(batchCallId), batchCallId] };
  }

  const start = parseDate(from);
  const end = parseDate(to, true);
  if (start || end) {
    match.created_at = {};
    if (start) match.created_at.$gte = start;
    if (end) match.created_at.$lte = end;
  }
  return match;
};

// Document-level filter: owner, campaign/run, date. Problem-level filters
// (category/severity/pincode/area) MUST run after $unwind, or one matching
// problem would drag every sibling problem on the same call into the results.
const buildCallFilter = (req) => ({ ...scopeFilter(req), 'problems.0': { $exists: true } });

// Post-unwind filter over the flattened problem fields. Location/identity
// dimensions come from the uploaded contact record (Aadhaar-style columns).
const buildProblemFilter = (req) => {
  const { pincode, area, village, mandal, district, street, gender, wardNo, pollBoothNo, category, severity, agent, q } = req.query;
  const match = {};

  const exact = (field, value) => {
    if (value && String(value).trim()) match[field] = String(value).trim();
  };
  const loose = (field, value) => {
    if (value && String(value).trim()) {
      match[field] = new RegExp(`^${escapeRegex(String(value).trim())}$`, 'i');
    }
  };

  exact('problems.pincode', pincode);
  if (severity && SEVERITIES.includes(String(severity).toLowerCase())) {
    match['problems.severity'] = String(severity).toLowerCase();
  }
  if (category) match['problems.category'] = String(category).trim().toLowerCase();
  if (gender) {
    const g = String(gender).trim().toLowerCase();
    if (['male', 'female', 'other'].includes(g)) match['problems.gender'] = g;
  }
  loose('problems.area', area);
  loose('problems.village', village);
  loose('problems.mandal', mandal);
  loose('problems.district', district);
  loose('problems.street', street);
  loose('problems.ward_no', wardNo);
  loose('problems.poll_booth_no', pollBoothNo);
  if (agent) {
    match.$or = [
      { agentDisplayName: String(agent) },
      { agent_display_name: String(agent) },
    ];
  }
  if (q && String(q).trim()) {
    const rx = new RegExp(escapeRegex(String(q).trim()), 'i');
    const textOr = [
      { 'problems.quote': rx },
      { 'problems.label': rx },
      { 'problems.area': rx },
      { 'problems.street': rx },
      { 'problems.village': rx },
      { 'problems.district': rx },
      { 'problems.person_name': rx },
      { 'problems.guardian_name': rx },
      { customer_name: rx },
      { phone_number: rx },
    ];
    if (match.$or) {
      const agentOr = match.$or;
      delete match.$or;
      match.$and = [{ $or: agentOr }, { $or: textOr }];
    } else {
      match.$or = textOr;
    }
  }
  return match;
};


// One row per (campaign, phone, category): a person reporting the same
// problem across repeat calls is still one problem for the campaign.
const dedupeStage = {
  $group: {
    _id: {
      campaign: '$campaign_id',
      phone: '$phone_number',
      category: '$problems.category',
    },
    category: { $first: '$problems.category' },
    label: { $first: '$problems.label' },
    severity: { $first: '$problems.severity' },
    quote: { $first: '$problems.quote' },
    pincode: { $first: '$problems.pincode' },
    area: { $first: '$problems.area' },
    village: { $first: '$problems.village' },
    mandal: { $first: '$problems.mandal' },
    district: { $first: '$problems.district' },
    street: { $first: '$problems.street' },
    address: { $first: '$problems.address' },
    person_name: { $first: '$problems.person_name' },
    guardian_name: { $first: '$problems.guardian_name' },
    gender: { $first: '$problems.gender' },
    age: { $first: '$problems.age' },
    ward_no: { $first: '$problems.ward_no' },
    poll_booth_no: { $first: '$problems.poll_booth_no' },
    confidence: { $first: '$problems.confidence' },
    phone_number: { $first: '$phone_number' },
    customer_name: { $first: '$customer_name' },
    campaign_id: { $first: '$campaign_id' },
    campaign_name: { $first: '$campaign_name' },
    batch_call_id: { $first: '$batch_call_id' },
    call_id: { $first: '$_id' },
    call_date: { $first: '$created_at' },
    recording_link: { $first: '$recording_link' },
    agent_name: { $first: { $ifNull: ['$agentDisplayName', '$agent_display_name'] } },
  },
};

const severityRank = (value) => {
  const i = SEVERITIES.indexOf(String(value || '').toLowerCase());
  return i === -1 ? 1 : i;
};

export const getProblemSummary = ErrorWrapper(async (req, res) => {
  const callMatch = buildCallFilter(req);
  const problemMatch = buildProblemFilter(req);

  const [rows, facets] = await Promise.all([
    CallLog.aggregate([
      { $match: callMatch },
      { $unwind: '$problems' },
      { $match: problemMatch },
      // Newest first so $first in the dedupe group keeps the latest evidence.
      { $sort: { created_at: -1 } },
      dedupeStage,
    ]),
    CallLog.aggregate([
      // Same campaign/batch/date scope as the rows, but WITHOUT the problem
      // filters — otherwise picking one pincode would erase every other option.
      { $match: callMatch },
      { $unwind: '$problems' },
      {
        $group: {
          _id: null,
          categories: { $addToSet: { category: '$problems.category', label: '$problems.label' } },
          pincodes: { $addToSet: '$problems.pincode' },
          areas: { $addToSet: '$problems.area' },
          villages: { $addToSet: '$problems.village' },
          mandals: { $addToSet: '$problems.mandal' },
          districts: { $addToSet: '$problems.district' },
          streets: { $addToSet: '$problems.street' },
          wards: { $addToSet: '$problems.ward_no' },
          booths: { $addToSet: '$problems.poll_booth_no' },
          genders: { $addToSet: '$problems.gender' },
          campaigns: { $addToSet: { id: '$campaign_id', name: '$campaign_name' } },
          agents: { $addToSet: { $ifNull: ['$agentDisplayName', '$agent_display_name'] } },
        },
      },
    ]),
  ]);

  const categories = new Map();
  const pincodes = new Map();
  const areas = new Map();
  const districts = new Map();
  const mandals = new Map();
  const villages = new Map();
  const wards = new Map();
  const booths = new Map();
  const genders = new Map();
  const severities = { low: 0, medium: 0, high: 0, critical: 0 };
  const people = new Set();
  let critical = 0;

  const bump = (map, key) => {
    if (key) map.set(key, (map.get(key) || 0) + 1);
  };

  for (const row of rows) {
    const key = row.category;
    const entry = categories.get(key) || {
      category: key,
      label: row.label || key.replace(/_/g, ' '),
      count: 0,
      people: new Set(),
      severity: 'low',
    };
    entry.count += 1;
    entry.people.add(row.phone_number);
    if (severityRank(row.severity) > severityRank(entry.severity)) entry.severity = row.severity;
    categories.set(key, entry);

    const sev = SEVERITIES.includes(row.severity) ? row.severity : 'medium';
    severities[sev] += 1;
    if (sev === 'critical') critical += 1;

    people.add(row.phone_number);
    bump(pincodes, row.pincode);
    bump(areas, row.area);
    bump(districts, row.district);
    bump(mandals, row.mandal);
    bump(villages, row.village);
    bump(wards, row.ward_no);
    bump(booths, row.poll_booth_no);
    bump(genders, row.gender);
  }

  const facet = facets[0] || {};
  const uniqueFacet = (list, key = 'category') => {
    const seen = new Map();
    for (const item of list || []) {
      if (!item) continue;
      const id = typeof item === 'object' ? item[key] : item;
      if (!id) continue;
      if (!seen.has(id)) seen.set(id, typeof item === 'object' ? item : { [key]: item });
    }
    return [...seen.values()];
  };

  res.json({
    success: true,
    data: {
      totals: {
        problems: rows.length,
        people: people.size,
        categories: categories.size,
        critical,
      },
      categories: [...categories.values()]
        .map((c) => ({ ...c, people: c.people.size }))
        .sort((a, b) => b.count - a.count),
      severities,
      pincodes: [...pincodes.entries()]
        .map(([pincode, count]) => ({ pincode, count }))
        .sort((a, b) => b.count - a.count),
      areas: [...areas.entries()]
        .map(([area, count]) => ({ area, count }))
        .sort((a, b) => b.count - a.count),
      districts: [...districts.entries()]
        .map(([district, count]) => ({ district, count }))
        .sort((a, b) => b.count - a.count),
      mandals: [...mandals.entries()]
        .map(([mandal, count]) => ({ mandal, count }))
        .sort((a, b) => b.count - a.count),
      villages: [...villages.entries()]
        .map(([village, count]) => ({ village, count }))
        .sort((a, b) => b.count - a.count),
      wards: [...wards.entries()]
        .map(([ward, count]) => ({ ward, count }))
        .sort((a, b) => b.count - a.count),
      pollBooths: [...booths.entries()]
        .map(([pollBooth, count]) => ({ pollBooth, count }))
        .sort((a, b) => b.count - a.count),
      genders: [...genders.entries()]
        .map(([gender, count]) => ({ gender, count }))
        .sort((a, b) => b.count - a.count),
      facets: {
        categories: uniqueFacet(facet.categories).filter((c) => c.category),
        pincodes: uniqueFacet(facet.pincodes, 'pincode').filter((p) => p.pincode),
        areas: uniqueFacet(facet.areas, 'area').filter((a) => a.area),
        villages: uniqueFacet(facet.villages, 'village').filter((v) => v.village),
        mandals: uniqueFacet(facet.mandals, 'mandal').filter((m) => m.mandal),
        districts: uniqueFacet(facet.districts, 'district').filter((d) => d.district),
        streets: uniqueFacet(facet.streets, 'street').filter((s) => s.street),
        wards: uniqueFacet(facet.wards, 'ward').filter((w) => w.ward),
        pollBooths: uniqueFacet(facet.booths, 'pollBooth').filter((b) => b.pollBooth),
        genders: [...new Set((facet.genders || []).filter(Boolean))].sort(),
        campaigns: uniqueFacet(facet.campaigns, 'id').filter((c) => c.id),
        agents: [...new Set((facet.agents || []).filter(Boolean))],
      },
    },
  });
});

// Whole-campaign rollup for the campaign page: call volume + problem analysis
// across every run of the campaign, plus a short plain-English AI summary.
// The narrative is cached by its own input numbers so repeat views are free.
const NARRATIVE_TTL_MS = 15 * 60 * 1000;
const narrativeCache = new Map();

const NARRATIVE_SYSTEM_PROMPT = [
  'You are a data analyst briefing a non-technical civic officer on a completed phone survey campaign.',
  'Write 3 to 5 short sentences of plain English. No jargon, no bullet points, no markdown, no headings.',
  'State: how many calls were made and answered, how many problem reports came in, the one or two dominant problems with their counts, where they concentrate (ward, poll booth, or area) if that data exists, and the worst severity seen.',
  'Use ONLY the numbers in the JSON. Never invent figures, places, or causes. If a section is empty, simply omit it.',
].join(' ');

// The workspace already holds a paid Google key (the same one the voice agent
// uses), so the narrative runs on Gemini first and only falls back to the Groq
// free tier if that key is missing or the call fails.
const GEMINI_NARRATIVE_MODEL = process.env.GEMINI_NARRATIVE_MODEL || 'gemini-3.8-flash';

const geminiNarrative = (rollup) =>
  geminiGenerateText({
    model: GEMINI_NARRATIVE_MODEL,
    systemInstruction: NARRATIVE_SYSTEM_PROMPT,
    parts: [{ text: JSON.stringify(rollup) }],
    temperature: 0.3,
    maxOutputTokens: 400,
  });

const groqNarrative = async (rollup) => {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;

  const response = await axios.post(
    `${process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1'}/chat/completions`,
    {
      model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
      messages: [
        { role: 'system', content: NARRATIVE_SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(rollup) },
      ],
      temperature: 0.3,
      max_tokens: 400,
      reasoning_effort: 'low',
      reasoning_format: 'hidden',
    },
    { timeout: 25000, headers: { Authorization: `Bearer ${apiKey}` } }
  );

  const text = String(response.data?.choices?.[0]?.message?.content || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  return text || null;
};

const summarizeRollup = async (rollup) => {
  const key = JSON.stringify(rollup);
  const hit = narrativeCache.get(key);
  if (hit && Date.now() - hit.at < NARRATIVE_TTL_MS) return hit.text;

  let text = null;
  let used = null;
  try {
    text = await geminiNarrative(rollup);
    used = text ? 'gemini' : null;
  } catch (error) {
    console.warn('Gemini narrative failed:', error.message);
  }
  if (!text) {
    try {
      text = await groqNarrative(rollup);
      used = text ? 'groq' : null;
    } catch (error) {
      console.warn('Campaign narrative failed:', error.message);
    }
  }
  if (!text) return null;

  console.log(`Campaign narrative generated via ${used}`);
  narrativeCache.set(key, { text, at: Date.now() });
  // ponytail: unbounded map, one entry per distinct rollup. Bounded enough for
  // the handful of campaigns viewed per session; add an LRU if it ever grows.
  return text;
};

export const getCampaignSummary = ErrorWrapper(async (req, res) => {
  const scope = scopeFilter(req);

  const [callsAgg] = await CallLog.aggregate([
    { $match: scope },
    {
      $facet: {
        totals: [{ $group: { _id: null, calls: { $sum: 1 } } }],
        answered: [
          { $match: { $or: [{ call_status: 'completed' }, { answered: true }] } },
          { $group: { _id: null, n: { $sum: 1 } } },
        ],
        failed: [
          { $match: { call_status: { $in: ['failed', 'missed'] } } },
          { $group: { _id: null, n: { $sum: 1 } } },
        ],
        avgDuration: [
          { $match: { call_duration_seconds: { $gt: 0 } } },
          { $group: { _id: null, v: { $avg: '$call_duration_seconds' } } },
        ],
        name: [
          { $match: { campaign_name: { $nin: [null, '', 'unknown'] } } },
          { $group: { _id: '$campaign_name' } },
        ],
        span: [
          { $group: { _id: null, first: { $min: '$created_at' }, last: { $max: '$created_at' } } },
        ],
      },
    },
  ]);

  const [probAgg] = await CallLog.aggregate([
    { $match: { ...scope, 'problems.0': { $exists: true } } },
    { $unwind: '$problems' },
    { $sort: { created_at: -1 } },
    dedupeStage,
    {
      $facet: {
        totals: [
          { $group: { _id: null, problems: { $sum: 1 }, people: { $addToSet: '$phone_number' } } },
        ],
        categories: [
          { $group: { _id: '$category', label: { $first: '$label' }, count: { $sum: 1 }, severity: { $first: '$severity' } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ],
        severities: [{ $group: { _id: '$severity', n: { $sum: 1 } } }],
        wards: [
          { $match: { ward_no: { $nin: [null, ''] } } },
          { $group: { _id: '$ward_no', n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 10 },
        ],
        booths: [
          { $match: { poll_booth_no: { $nin: [null, ''] } } },
          { $group: { _id: '$poll_booth_no', n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 10 },
        ],
        districts: [
          { $match: { district: { $nin: [null, ''] } } },
          { $group: { _id: '$district', n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 10 },
        ],
        areas: [
          { $match: { area: { $nin: [null, ''] } } },
          { $group: { _id: '$area', n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 10 },
        ],
      },
    },
  ]);

  const c = callsAgg || {};
  const p = probAgg || {};
  const callsFacet = (k) => (c[k]?.[0]?.n || 0);

  const totalCalls = c.totals?.[0]?.calls || 0;
  const answeredCalls = callsFacet('answered');
  const failedCalls = callsFacet('failed');
  const totalProblems = p.totals?.[0]?.problems || 0;
  const people = p.totals?.[0]?.people?.length || 0;

  const severities = { low: 0, medium: 0, high: 0, critical: 0 };
  for (const s of p.severities || []) {
    if (SEVERITIES.includes(s._id)) severities[s._id] = s.n;
  }

  const list = (facet, key) => (facet || []).map((r) => ({ [key]: r._id, count: r.n }));

  const data = {
    campaignId: String(req.query.campaignId || '') || null,
    campaignName: c.name?.[0]?._id || null,
    calls: {
      total: totalCalls,
      answered: answeredCalls,
      failed: failedCalls,
      successRate: totalCalls > 0 ? Number(((answeredCalls / totalCalls) * 100).toFixed(1)) : 0,
      averageDurationSeconds: c.avgDuration?.[0]?.v ? Math.round(c.avgDuration[0].v) : 0,
      firstCallAt: c.span?.[0]?.first || null,
      lastCallAt: c.span?.[0]?.last || null,
    },
    problems: {
      total: totalProblems,
      people,
      categories: (p.categories || []).map((r) => ({ category: r._id, label: r.label || r._id, count: r.count, severity: r.severity })),
      severities,
      wards: list(p.wards, 'ward'),
      pollBooths: list(p.booths, 'pollBooth'),
      districts: list(p.districts, 'district'),
      areas: list(p.areas, 'area'),
    },
    narrative: null,
  };

  try {
    data.narrative = await summarizeRollup({
      calls: data.calls,
      problems: {
        total: data.problems.total,
        people: data.problems.people,
        topCategories: data.problems.categories.slice(0, 5),
        severities: data.problems.severities,
        topWards: data.problems.wards.slice(0, 5),
        topPollBooths: data.problems.pollBooths.slice(0, 5),
        topDistricts: data.problems.districts.slice(0, 3),
        topAreas: data.problems.areas.slice(0, 3),
      },
    });
  } catch (error) {
    // A missing/slow LLM key must never break the numeric summary.
    console.error('Campaign narrative failed:', error.message);
  }

  res.json({ success: true, data });
});

export const getProblemPeople = ErrorWrapper(async (req, res) => {
  const callMatch = buildCallFilter(req);
  const problemMatch = buildProblemFilter(req);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25));

  const [result] = await CallLog.aggregate([
    { $match: callMatch },
    { $unwind: '$problems' },
    { $match: problemMatch },
    { $sort: { created_at: -1 } },
    dedupeStage,
    { $sort: { call_date: -1 } },
    {
      $facet: {
        rows: [{ $skip: (page - 1) * limit }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    },
  ]);

  const rows = (result?.rows || []).map((row) => ({
    ...row,
    _id: String(row.call_id),
    call_id: String(row.call_id),
  }));
  const total = result?.total?.[0]?.count || 0;

  res.json({
    success: true,
    data: rows,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  });
});

// Campaign selector for the global dashboard: only campaigns that actually
// produced problem rows, so the dropdown never lists empty noise.
export const getProblemCampaigns = ErrorWrapper(async (req, res) => {
  const rows = await CallLog.aggregate([
    { $match: { owner: ownerMatch(req.user._id), 'problems.0': { $exists: true } } },
    { $group: { _id: '$campaign_id', name: { $first: '$campaign_name' }, count: { $sum: 1 } } },
    { $match: { _id: { $nin: [null, '', 'unknown'] } } },
    { $sort: { count: -1 } },
  ]);

  res.json({
    success: true,
    data: rows.map((r) => ({ campaignId: String(r._id), name: r.name || 'Untitled campaign', calls: r.count })),
  });
});

// Full call row for the drill-down drawer (transcript + recording), scoped to
// the owner so a problem row can never expose another tenant's call.
export const getProblemCall = ErrorWrapper(async (req, res) => {
  const { callId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(callId)) {
    return res.status(400).json({ success: false, message: 'Invalid call id' });
  }
  const call = await CallLog.findOne({ _id: callId, owner: ownerMatch(req.user._id) }).lean();
  if (!call) {
    return res.status(404).json({ success: false, message: 'Call not found' });
  }
  res.json({ success: true, data: call });
});

export default { getProblemSummary, getProblemPeople, getProblemCampaigns, getProblemCall, getCampaignSummary };
