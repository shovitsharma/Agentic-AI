// Import this FIRST in any test that touches the database or job queue.
// It points everything at throwaway local services so a test can never reach production,
// even if a developer's .env file contains production addresses.
process.env.REDIS_HOST = '127.0.0.1';
process.env.REDIS_PORT = process.env.TEST_REDIS_PORT || '6399';
process.env.REDIS_PASSWORD = '';
process.env.REDIS_USERNAME = '';
process.env.REDIS_TLS = 'false';
export const TEST_MONGO_URI = process.env.TEST_MONGO_URI || `mongodb://127.0.0.1:27555/tezcall_agent_test_${process.pid}`;
