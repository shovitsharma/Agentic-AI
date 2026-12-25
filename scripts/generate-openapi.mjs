// Generates openapi.json from the Express route files.
// Run with: npm run openapi:generate
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ROUTES_DIR = path.join(ROOT, 'routes');

const MOUNTS = [
  { file: 'password.js', base: '/api/password', tag: 'Password' },
  { file: 'auth.js', base: '/api/auth', tag: 'Auth' },
  { file: 'googleAuth.js', base: '/api/auth', tag: 'Auth' },
  { file: 'configurationBlueprint.js', base: '/api/configuration-blueprints', tag: 'Configuration Blueprints', legacy: true },
  { file: 'assistant.js', base: '/api/assistants', tag: 'Assistants', legacy: true },
  { file: 'telephony.js', base: '/api/telephony', tag: 'Telephony' },
  { file: 'knowledgeBase.js', base: '/api/knowledge-base', tag: 'Knowledge Base' },
  { file: 'flowRoutes.js', base: '/api/flow', tag: 'Flows' },
  { file: 'vectorStore.js', base: '/api/vector-store', tag: 'Vector Store' },
  { file: 'providerConfigRoutes.js', base: '/api/provider-config', tag: 'Provider Config' },
  { file: 'batchCallRoutes.js', base: '/api/batch-calls', tag: 'Batch Calls', legacy: true },
  { file: 'callLogs.js', base: '/api/call-logs', tag: 'Call Logs' },
  { file: 'recording.js', base: '/api/recordings', tag: 'Recordings', legacy: true },
  { file: 'contactUs.js', base: '/api/contact-us', tag: 'Contact Us' },
  { file: 'vectorStoreProvider.js', base: '/api/vector-store-provider', tag: 'Vector Store Provider', legacy: true },
  { file: 'sipTrunk.js', base: '/api/sip-trunks', tag: 'SIP Trunks', legacy: true },
  { file: 'inboundConfiguration.js', base: '/api/inbound-configurations', tag: 'Inbound Configuration', legacy: true },
  { file: 'redashRoutes.js', base: '/api/redash', tag: 'Redash', legacy: true },
  { file: 'campaignRoutes.js', base: '/api/campaign', tag: 'Campaigns', legacy: true },
  { file: 'problemRoutes.js', base: '/api/problems', tag: 'Problems', legacy: true },
  { file: 'internal.js', base: '/api/internal', tag: 'Internal', legacy: true },
  { file: 'dnc.js', base: '/api/dnc', tag: 'DNC', legacy: true },
  { file: 'holidays.js', base: '/api/holidays', tag: 'Holidays', legacy: true },
  { file: 'credentialRoutes.js', base: '/api/credentials', tag: 'Credentials', legacy: true },
  { file: 'consentRoutes.js', base: '/api/consents', tag: 'Consents', legacy: true },
  { file: 'metaWhatsApp.js', base: '/api/meta-whatsapp', tag: 'Meta WhatsApp', legacy: true },
  { file: 'whatsappWebhook.js', base: '/api/whatsapp/webhook', tag: 'WhatsApp Webhooks' },
  { file: 'whatsappFlowPublic.js', base: '/api/whatsapp/flows', tag: 'WhatsApp Flows (Public)' },
  { file: 'whatsapp.js', base: '/api/whatsapp', tag: 'WhatsApp' },
  { file: 'facebookLead.js', base: '/api/facebook-leads', tag: 'Facebook Leads', legacy: true },
  { file: 'voiceClone.js', base: '/api/voices', tag: 'Voice Cloning', legacy: true },
  { file: 'train.js', base: '/api/train', tag: 'Training', legacy: true },
  { file: 'billing.js', base: '/api/billing', tag: 'Billing' },
  { file: 'audioAssets.js', base: '/api/audio-assets', tag: 'Audio Assets', legacy: true },
  { file: 'appointments.js', base: '/api/appointments', tag: 'Appointments', legacy: true },
  { file: 'caEnquiry.js', base: '/api/ca-enquiry', tag: 'CA Enquiry' },
  { file: 'caProposalResponse.js', base: '/api/ca-proposals', tag: 'CA Proposals (Public)' },
  { file: 'caPaymentWebhook.js', base: '/api/ca-payment-webhook', tag: 'CA Payments (Webhook)' },
  { file: 'caPortalAuth.js', base: '/api/ca-portal', tag: 'CA Portal' },
  { file: 'caPublicApi.js', base: '/api/ca/v1', tag: 'CA Public API' },
  { file: 'ca.js', base: '/api/ca', tag: 'CA' },
  { file: 'masterData.js', base: '/api/master-data', tag: 'Master Data', legacy: true },
];

const AUTH_TOKENS = [
  { token: 'caPortalAuth', schemes: ['cookieAuth'] },
  { token: 'caApiKey', schemes: ['caApiKey'] },
  { token: 'serviceAuth', schemes: ['serviceToken'] },
  { token: 'verifyJWT', schemes: ['bearerAuth', 'cookieAuth'] },
  // requireAdmin is exported as [verifyJWT, requireAdmin].
  { token: 'requireAdmin', schemes: ['bearerAuth', 'cookieAuth'] },
];

const NOISE = new Set([
  'req', 'res', 'next', 'err', 'error', '_req', '_res', '_next',
  'async', 'await', 'return', 'true', 'false', 'null', 'undefined',
  'if', 'else', 'const', 'let', 'var', 'new', 'function', 'upload',
  'single', 'array', 'fields', 'file', 'files',
]);

function extractArgs(text, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return text.slice(openIdx + 1, i);
    }
  }
  return text.slice(openIdx + 1);
}

function humanize(name) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function deriveSummary(method, routePath, args) {
  if (args.includes('=>')) return `${method.toUpperCase()} ${routePath}`;
  const withoutPath = args.replace(/^\s*(['"])(.*?)\1\s*,?/, '');
  const identifiers = withoutPath.match(/[A-Za-z_$][\w$]*/g) || [];
  const meaningful = identifiers.filter((id) => !NOISE.has(id));
  const last = meaningful[meaningful.length - 1];
  if (!last) return `${method.toUpperCase()} ${routePath}`;
  return humanize(last);
}

function fullPath(base, routePath) {
  if (!routePath || routePath === '/') return base;
  return `${base.replace(/\/$/, '')}/${routePath.replace(/^\//, '')}`;
}

function toOpenApiPath(routePath) {
  return routePath.replace(/:([A-Za-z0-9_]+)\??/g, '{$1}');
}

const paths = {};
const operationIds = new Set();
const tags = new Map();
let operationCount = 0;

function addOperation(method, routePath, meta) {
  const oaPath = toOpenApiPath(routePath);
  const baseId = `${method}_${oaPath.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`.toLowerCase();
  let operationId = baseId || method;
  let n = 2;
  while (operationIds.has(operationId)) operationId = `${baseId}_${n++}`;
  operationIds.add(operationId);

  const params = [];
  const seen = new Set();
  const paramRegex = /:([A-Za-z0-9_]+)(\?)?/g;
  const rawForParams = meta.rawPath || '';
  let m;
  while ((m = paramRegex.exec(rawForParams))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    params.push({
      name: m[1],
      in: 'path',
      required: !m[2],
      schema: { type: 'string' },
    });
  }
  if (!rawForParams) {
    const braceRegex = /\{([A-Za-z0-9_]+)\}/g;
    while ((m = braceRegex.exec(oaPath))) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      params.push({ name: m[1], in: 'path', required: true, schema: { type: 'string' } });
    }
  }

  const tagsForOp = [meta.tag];
  if (meta.legacy) tagsForOp.push('Legacy');

  const operation = {
    operationId,
    summary: meta.summary,
    tags: tagsForOp,
    ...(params.length ? { parameters: params } : {}),
    ...(meta.security?.length ? { security: meta.security.map((s) => ({ [s]: [] })) } : {}),
    responses: {
      200: { description: 'Successful response', content: { 'application/json': { schema: { type: 'object' } } } },
      default: {
        description: 'Error response',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                success: { type: 'boolean' },
                message: { type: 'string' },
                statusCode: { type: 'integer' },
                requestId: { type: 'string' },
              },
            },
          },
        },
      },
    },
  };

  if (meta.multipart) {
    operation.requestBody = {
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: { file: { type: 'string', format: 'binary' } },
          },
        },
      },
    };
  }

  if (meta.legacy) operation['x-legacy'] = true;

  if (!paths[oaPath]) paths[oaPath] = {};
  paths[oaPath][method] = operation;
  operationCount++;
}

for (const mount of MOUNTS) {
  const filePath = path.join(ROUTES_DIR, mount.file);
  if (!fs.existsSync(filePath)) {
    console.warn(`[openapi] missing route file: ${mount.file}`);
    continue;
  }
  const text = fs.readFileSync(filePath, 'utf8');
  tags.set(mount.tag, { name: mount.tag });

  const securityUseLines = [];
  const useRegex = /router\.use\(([^)]*)\)/g;
  let um;
  while ((um = useRegex.exec(text))) {
    const line = text.slice(0, um.index).split('\n').length;
    securityUseLines.push({ line, args: um[1] });
  }

  const routeRegex = /router\.(get|post|put|patch|delete)\s*\(/g;
  let rm;
  while ((rm = routeRegex.exec(text))) {
    const method = rm[1];
    const openIdx = rm.index + rm[0].length - 1;
    const args = extractArgs(text, openIdx);
    const pathMatch = args.match(/^\s*(['"])(.*?)\1/);
    if (!pathMatch) continue;

    const line = text.slice(0, rm.index).split('\n').length;
    const routePath = pathMatch[2];
    const oaPath = fullPath(mount.base, toOpenApiPath(routePath));

    const security = new Set();
    for (const use of securityUseLines) {
      if (use.line >= line) continue;
      for (const rule of AUTH_TOKENS) {
        if (use.args.includes(rule.token)) rule.schemes.forEach((s) => security.add(s));
      }
    }
    for (const rule of AUTH_TOKENS) {
      if (args.includes(rule.token)) rule.schemes.forEach((s) => security.add(s));
    }

    const multipart = /upload\.(single|array|fields)\(|uploadDocument|uploadPortalFile/.test(args);

    addOperation(method, oaPath, {
      tag: mount.tag,
      legacy: Boolean(mount.legacy),
      summary: deriveSummary(method, routePath, args),
      security: [...security],
      multipart,
      rawPath: routePath,
    });
  }
}

// Inline health check defined directly in server.js.
tags.set('Health', { name: 'Health' });
addOperation('get', '/api/health', {
  tag: 'Health',
  summary: 'Get service health status',
  security: [],
  multipart: false,
});

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const spec = {
  openapi: '3.0.3',
  info: {
    title: 'TezCall Agent Node API',
    version: pkg.version || '1.0.0',
    description:
      'Auto-generated API reference for the TezCall agent Node.js server. ' +
      'Endpoints marked with the Legacy tag are only enabled when LEGACY_ROUTES_ENABLED is true.',
  },
  servers: [
    { url: 'http://localhost:5000', description: 'Local development' },
    { url: '/', description: 'Current host' },
  ],
  tags: [...tags.values()].map((t) => ({ name: t.name })),
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      cookieAuth: { type: 'apiKey', in: 'cookie', name: 'AccessToken' },
      caApiKey: {
        type: 'http',
        scheme: 'bearer',
        description: 'CA public API key (ca_live_...).',
      },
      serviceToken: { type: 'apiKey', in: 'header', name: 'x-service-token' },
    },
  },
  paths,
};

const outFile = path.join(ROOT, 'openapi.json');
fs.writeFileSync(outFile, JSON.stringify(spec, null, 2) + '\n');

console.log(`[openapi] wrote ${path.relative(ROOT, outFile)}`);
console.log(`[openapi] ${operationCount} operations across ${Object.keys(paths).length} paths`);
