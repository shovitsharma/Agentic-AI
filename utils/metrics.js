// Small in-process counters for background jobs, reported by /api/health.
const counters = new Map();

const keyFor = (queue, status) => `${queue}:${status}`;

export const incrementJobCounter = (queue, status, amount = 1) => {
  const key = keyFor(queue, status);
  counters.set(key, (counters.get(key) || 0) + amount);
};

export const jobCounters = () => {
  const output = {};
  for (const [key, value] of counters.entries()) {
    const [queue, status] = key.split(':');
    output[queue] = output[queue] || {};
    output[queue][status] = value;
  }
  return output;
};

export const resetJobCounters = () => counters.clear();
