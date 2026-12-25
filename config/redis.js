import Redis from 'ioredis';
import dotenv from 'dotenv';

dotenv.config();

class FallbackCache {
  constructor() {
    this.cache = new Map();
    console.warn('Using fallback in-memory cache instead of Redis');
  }

  async get(key) {
    return this.cache.get(key) || null;
  }

  async set(key, value, ttl = null) {
    this.cache.set(key, value);
    if (ttl) {
      setTimeout(() => this.cache.delete(key), ttl * 1000);
    }
    return 'OK';
  }

  async del(key) {
    return this.cache.delete(key) ? 1 : 0;
  }

  async incr(key) {
    const value = (this.cache.get(key) || 0) + 1;
    this.cache.set(key, value);
    return value;
  }

  async exists(key) {
    return this.cache.has(key) ? 1 : 0;
  }

  async call(...args) {
    const [command, key, ...rest] = args;
    switch (command.toLowerCase()) {
      case 'get':
        return this.get(key);
      case 'set':
        return this.set(key, rest[0]);
      case 'del':
        return this.del(key);
      case 'incr':
        return this.incr(key);
      default:
        return null;
    }
  }
}

const createRedisClient = () => {
  let redisClient;
  let useFallback = false;

  const createClientWithOptions = (options) => {
    try {
      const client = new Redis(options);

      client.on('error', (err) => {
        console.error('Redis Client Error:', err);
        useFallback = true;
      });

      client.on('connect', () => {
        console.log('Redis client connected successfully');
        useFallback = false;
      });

      return client;
    } catch (error) {
      console.error('Failed to create Redis client:', error);
      useFallback = true;
      return null;
    }
  };

  const connectionStrategies = [
    {
      host: process.env.REDIS_HOST,
      port: parseInt(process.env.REDIS_PORT),
      password: process.env.REDIS_PASSWORD,
      username: process.env.REDIS_USERNAME,
      maxRetriesPerRequest: 3,
      connectTimeout: 5000,
      retryStrategy: (times) => {
        if (times > 3) return null;
        return Math.min(times * 50, 2000);
      }
    },
    {
      host: process.env.REDIS_HOST,
      port: parseInt(process.env.REDIS_PORT),
      password: process.env.REDIS_PASSWORD,
      username: process.env.REDIS_USERNAME,
      tls: {
        rejectUnauthorized: false,
        servername: process.env.REDIS_HOST
      },
      maxRetriesPerRequest: 3,
      connectTimeout: 5000
    }
  ];

  for (const options of connectionStrategies) {
    redisClient = createClientWithOptions(options);
    if (redisClient) break;
  }

  if (!redisClient || useFallback) {
    console.warn('Falling back to in-memory cache');
    return new FallbackCache();
  }

  return {
    getClient: () => useFallback ? new FallbackCache() : redisClient,
    isRedisAvailable: () => !useFallback
  };
};

const redisManager = createRedisClient();

export default redisManager.getClient;
export const isRedisAvailable = () => redisManager.isRedisAvailable();