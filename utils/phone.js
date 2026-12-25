const phoneE164Regex = /^(\+?\d{1,3}[-.]?)?\d{10}$/;

// Normalizes raw input to E.164. Bare 10-digit numbers default to India (+91);
// a trunk-prefix 0 is stripped; international numbers keep their country code.
// Returns null when the value cannot be a dialable number.
export const normalizePhoneNumber = (value, defaultCountryCode = '91') => {
    if (value === null || value === undefined || value === '') return null;
    const strValue = String(value).replace(/[-()\s.]/g, '');
    if (!phoneE164Regex.test(strValue)) return null;
    const digits = strValue.replace(/\D/g, '');
    if (digits.length === 10 && /^\d{1,3}$/.test(String(defaultCountryCode))) return `+${defaultCountryCode}${digits}`;
    if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
    if (digits.length > 10 && digits.length <= 15) return `+${digits}`;
    return null;
};
