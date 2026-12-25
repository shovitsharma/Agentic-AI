import { runAgentTurn as runLegacyAgentTurn } from '../caOperationAgent.js';
import { runToolAgentTurn } from './engine.js';

/**
 * The assistant's entry point.
 *
 * Uses the tool-calling engine. If it fails for any reason (no API key, model outage, timeout, empty answer),
 * the older assistant answers instead, so a chat never goes dead. Set CA_AGENT_ENGINE=legacy on the
 * server to switch the new engine off entirely.
 */
export const runAgentTurnSmart = async (params) => {
  // The two engines take different `llm` helpers, so the older one never receives the new one's.
  const { llm: _newEngineModel, ...legacyParams } = params;
  if (String(process.env.CA_AGENT_ENGINE || '').toLowerCase() === 'legacy') {
    return runLegacyAgentTurn(legacyParams);
  }
  try {
    return await runToolAgentTurn(params);
  } catch (error) {
    console.warn('[caAgent] tool engine failed, using the legacy assistant:', error.message);
    return runLegacyAgentTurn(legacyParams);
  }
};
