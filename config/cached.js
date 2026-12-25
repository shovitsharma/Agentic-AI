import getRedisClient, { isRedisAvailable } from '../config/redis.js';

const getCached = async (key) => {
  try {
    const redis = getRedisClient();
    const cachedValue = await redis.get(key);

    if (!cachedValue) return null;

    try {
      return JSON.parse(cachedValue);
    } catch (parseErr) {
      return cachedValue;
    }
  } catch (err) {
    console.error('Error fetching cached data:', err);
    return null;
  }
};

const setCached = async (key, value, ttl = 300) => {
  try {
    const redis = getRedisClient();

    if (isRedisAvailable()) {
      await redis.set(key, JSON.stringify(value), 'EX', ttl);
    } else {
      await redis.set(key, JSON.stringify(value), ttl);
    }
    return true;
  } catch (err) {
    console.error('Error setting cached data:', err);
    return false;
  }
};

const deleteCached = async (key) => {
  try {
    const redis = getRedisClient();
    await redis.del(key);
    return true;
  } catch (err) {
    console.error('Error deleting cached data:', err);
    return false;
  }
};

const keyExists = async (key) => {
  try {
    const redis = getRedisClient();
    const exists = await redis.exists(key);
    return exists === 1;
  } catch (err) {
    console.error('Error checking if key exists:', err);
    return false;
  }
};

export { getCached, setCached, deleteCached, keyExists, isRedisAvailable };