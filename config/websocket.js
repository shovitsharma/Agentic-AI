import { WebSocket, WebSocketServer } from 'ws';
import http from 'http';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import ImpersonationSession from '../models/ImpersonationSession.js';
import { hashToken, IMPERSONATION_COOKIE, resolveImpersonation } from '../services/impersonation.js';

const config = {
  pythonHost: process.env.PYTHON_WS_HOST || 'localhost',
  pythonPort: process.env.PYTHON_WS_PORT || 8000,
  pythonPath: '/ws/agent',
  maxReconnectAttempts: 5,
  wsPort: 8080
};

const frontendClients = new Map();
const frontendClientWorkspaces = new Map();
const GLOBAL_PYTHON_EVENTS = new Set(['connection_status', 'connection_update', 'agent_status']);
let pythonWs = null;
let wss = null;
let connectionAttempts = 0;
let reconnectTimer = null;
let currentAgentId = null;
let currentToken = null;

export function initializeWebSocketServer(server) {
  wss = new WebSocketServer({ server });

  wss.on('connection', async (ws, req) => {
    const cookies = Object.fromEntries(String(req.headers.cookie || '').split(';').map((part) => { const separator = part.indexOf('='); if (separator < 0) return []; const key = part.slice(0, separator).trim(); const raw = part.slice(separator + 1).trim(); try { return [decodeURIComponent(key), decodeURIComponent(raw)]; } catch { return []; } }).filter(([key, value]) => key && value));
    const token = cookies.AccessToken || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    let user;
    try { user = token ? jwt.verify(token, process.env.ACCESS_TOKEN_KEY) : null; } catch { user = null; }
    if (!user?.userId) { ws.close(1008, 'Authentication required'); return; }
    const account = await User.findById(user.userId).select('workspaceId role refreshToken').lean().catch(() => null);
    if (!account) { ws.close(1008, 'User not found'); return; }
    const authRequest = { cookies, actor: account, user: account, method: 'GET' };
    if (cookies[IMPERSONATION_COOKIE]) {
      try {
        await resolveImpersonation(authRequest, { clearCookie() {}, once() {} });
      } catch {
        ws.close(1008, 'Super admin session expired');
        return;
      }
    }
    const workspaceId = String(authRequest.user.workspaceId || authRequest.user._id);
    const clientId = Math.random().toString(36).substring(7);
    frontendClients.set(clientId, ws);
    frontendClientWorkspaces.set(clientId, workspaceId);
    ws.impersonationActorId = authRequest.impersonation ? String(account._id) : null;
    ws.impersonationHash = authRequest.impersonation ? hashToken(cookies[IMPERSONATION_COOKIE]) : null;
    if (ws.impersonationHash) {
      const checkSession = async () => {
        const now = new Date();
        const session = await ImpersonationSession.findOne({ tokenHash: ws.impersonationHash, revokedAt: null, expiresAt: { $gt: now }, lastSeenAt: { $gt: new Date(now.getTime() - 30 * 60_000) } }).select('loginHash').lean();
        const currentActor = session && await User.findById(account._id).select('role refreshToken').lean();
        if (!session || currentActor?.role !== 'super_admin' || currentActor.refreshToken !== cookies.RefreshToken || session.loginHash !== hashToken(cookies.RefreshToken || '')) {
          ws.close(1008, 'Super admin session ended');
        }
      };
      const interval = setInterval(() => checkSession().catch(() => ws.close(1011, 'Session check failed')), 10_000);
      ws.once('close', () => clearInterval(interval));
    }

    if (pythonWs && pythonWs.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'connection_status',
        status: 'connected',
        agentId: currentAgentId
      }));
    }

    ws.on('message', (raw) => {
      try {
        const message = JSON.parse(String(raw));
        if (message?.type === 'ping') ws.send(JSON.stringify({ type: 'pong', at: Date.now() }));
        // The workspace is established from the authenticated cookie/token;
        // client channel messages can never widen its subscription scope.
      } catch { /* Ignore malformed client frames. */ }
    });

    ws.on('close', () => {
      frontendClients.delete(clientId);
      frontendClientWorkspaces.delete(clientId);
    });

    ws.on('error', (error) => {
      console.error(`[WS] Frontend client error: ${clientId}`, error);
    });
  });

  return wss;
}

export function closeImpersonationSockets(actorId) {
  for (const ws of frontendClients.values()) {
    if (ws.impersonationActorId === String(actorId)) ws.close(1008, 'Super admin context changed');
  }
}

function connectToPythonWS(agentId, token) {
  if (connectionAttempts >= config.maxReconnectAttempts) {
    console.log(`[WS] Max reconnection attempts (${config.maxReconnectAttempts}) reached. Stopping.`);
    return null;
  }

  connectionAttempts++;

  if (!token || !agentId) {
    console.error('[WS] Token or Agent ID missing. Cannot connect.');
    return null;
  }

  const pythonWsUrl = `ws://${config.pythonHost}:${config.pythonPort}${config.pythonPath}/${agentId}?token=${encodeURIComponent(token)}`;

  console.log(`[WS] Connection attempt ${connectionAttempts}/${config.maxReconnectAttempts} to Python`);
  console.log(`[WS] Connecting to Python WebSocket for agent ${agentId}`);

  const ws = new WebSocket(pythonWsUrl);

  ws.on('open', () => {
    connectionAttempts = 0;
    broadcastToClients({
      type: 'connection_status',
      status: 'connected',
      message: 'Connected to Python WebSocket'
    });
  });

  ws.on('message', (data, isBinary) => {
    try {
      if (isBinary) {
        // Binary frames do not carry a verifiable workspace envelope.
        return;
      } else {
        const message = data.toString();
        let parsed;
        try { parsed = JSON.parse(message); } catch { parsed = null; }
        const workspace = parsed?.workspaceId || parsed?.workspace_id || parsed?.workspace;
        if (workspace) broadcastWorkspaceToClients(workspace, message);
        else if (GLOBAL_PYTHON_EVENTS.has(parsed?.type)) broadcastToClients(message);
      }
    } catch (error) {
      console.error(`[WS] Error processing message:`, error);
    }
  });

  ws.on('error', (error) => {
    console.error(`[WS] Error with Python WebSocket:`, error.message);
  });

  ws.on('close', (code, reason) => {
    pythonWs = null;

    if (connectionAttempts >= config.maxReconnectAttempts) {
      return;
    }

    const delay = Math.min(3000 * Math.pow(1.5, connectionAttempts - 1), 30000);

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
    }

    reconnectTimer = setTimeout(() => {
      pythonWs = connectToPythonWS(agentId, token);
    }, delay);
  });

  return ws;
}

function broadcastToClients(message) {
  let messageStr = typeof message === 'string' ? message : JSON.stringify(message);
  let sentCount = 0;

  for (const client of frontendClients.values()) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(messageStr);
      sentCount++;
    }
  }

  return sentCount > 0;
}

export function broadcastWorkspaceToClients(workspaceId, message) {
  const messageStr = typeof message === 'string' ? message : JSON.stringify(message);
  let sentCount = 0;
  for (const [clientId, client] of frontendClients.entries()) {
    if (frontendClientWorkspaces.get(clientId) !== String(workspaceId) || client.readyState !== WebSocket.OPEN) continue;
    client.send(messageStr); sentCount++;
  }
  return sentCount > 0;
}

export function updateWebSocketConnection(agentId, token) {
  console.log(`[WS] Updating connection for agent: ${agentId}`);

  currentAgentId = agentId;
  currentToken = token;
  connectionAttempts = 0;

  if (pythonWs) {
    pythonWs.close();
    pythonWs = null;
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  pythonWs = connectToPythonWS(currentAgentId, currentToken);

  broadcastToClients({
    type: 'connection_update',
    agentId: currentAgentId,
    message: 'WebSocket connection updated'
  });

  return true;
}
