// Pure call-budget math (no imports): minutes, blocks and caps.
// Billing runs in 30-second blocks; a block costs rate/2 rounded.
export const BLOCK_MINUTES = 0.5;

export const blockPaise = (ratePaisePerMin) => Math.round(ratePaisePerMin * BLOCK_MINUTES);

export const blocksForMinutes = (minutes) => Math.ceil(minutes / BLOCK_MINUTES);

export const estimatePaise = (ratePaisePerMin, maxMinutes) =>
  blocksForMinutes(maxMinutes) * blockPaise(ratePaisePerMin);

// Static calls can be shorter than one billing block. Require enough balance
// for their rounded block cost without applying the live-call 30s minimum cap.
export const staticCallBudget = (balancePaise, ratePaisePerMin, maxMinutes) => {
  const requiredPaise = estimatePaise(ratePaisePerMin, maxMinutes);
  return balancePaise >= requiredPaise
    ? { requiredPaise, cappedMinutes: maxMinutes }
    : null;
};

// Whole minutes the balance can afford at the tier rate.
export const affordableMinutes = (balancePaise, ratePaisePerMin) =>
  Math.floor(balancePaise / ratePaisePerMin);

// Effective call cap: flow max, bounded by affordability. Null when not even
// one block is affordable (caller must recharge).
export const capMinutes = (balancePaise, ratePaisePerMin, flowMaxMinutes) => {
  if (balancePaise < blockPaise(ratePaisePerMin)) return null;
  return Math.min(flowMaxMinutes, affordableMinutes(balancePaise, ratePaisePerMin));
};
