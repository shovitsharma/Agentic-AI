import crypto from 'crypto';

const normalizePem = (value) => String(value || '').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();

export const decryptFlowData = (payload, privateKey) => {
  const key = crypto.privateDecrypt({ key: normalizePem(privateKey), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', mgf1Hash: 'sha256' }, Buffer.from(payload.encrypted_aes_key, 'base64'));
  const encrypted = Buffer.from(payload.encrypted_flow_data, 'base64');
  const iv = Buffer.from(payload.initial_vector, 'base64');
  const tag = encrypted.subarray(-16);
  const decipher = crypto.createDecipheriv(key.length === 16 ? 'aes-128-gcm' : 'aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString('utf8');
  return { data: JSON.parse(plaintext), aesKey: key, requestIv: iv };
};

export const encryptFlowResponse = (data, aesKey, requestIv) => {
  const iv = Buffer.from(requestIv, 'base64');
  const flippedIv = Buffer.from(iv, 'hex');
  for (let index = 0; index < iv.length; index += 1) flippedIv[index] = (~iv[index]) & 0xff;
  const cipher = crypto.createCipheriv(aesKey.length === 16 ? 'aes-128-gcm' : 'aes-256-gcm', aesKey, flippedIv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return Buffer.concat([ciphertext, cipher.getAuthTag()]).toString('base64');
};
