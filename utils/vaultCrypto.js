import crypto from 'crypto';

// AES-256-GCM envelope for vault secrets. Key derives from VAULT_SECRET via
// scrypt; missing secret fails closed — better a loud 500 than silent plaintext.
const getKey = () => {
    const secret = process.env.VAULT_SECRET;
    if (!secret) {
        throw new Error('VAULT_SECRET is not configured');
    }
    return crypto.scryptSync(secret, 'outpero-vault-v1', 32);
};

export const encryptSecret = (plaintext) => {
    const key = getKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}.${tag.toString('base64')}.${ciphertext.toString('base64')}`;
};

export const decryptSecret = (envelope) => {
    const key = getKey();
    const [ivB64, tagB64, ctB64] = String(envelope || '').split('.');
    if (!ivB64 || !tagB64 || !ctB64) throw new Error('Malformed secret envelope');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(ctB64, 'base64')),
        decipher.final(),
    ]).toString('utf8');
};

export const maskSecret = () => '••••••••';
