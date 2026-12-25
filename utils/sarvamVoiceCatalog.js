// Sarvam Bulbul v4 Flash voice catalog (static: Sarvam exposes no list
// endpoint — /text-to-speech/voices 404s). Every id here is verified against
// the official v4 catalog (222 persona ids, <name>_<lang>_<style>) AND
// live-tested with a real synthesis call before being listed. Add other
// languages only after the same live test.
const SARVAM_V4_VOICES = {
  te: ['kavitha_te_conversation', 'pooja_te_conversation'],
};

const displayName = (id) => {
  const parts = String(id || '').split('_');
  if (parts.length < 3) return String(id || '');
  const name = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  const style = parts.slice(2).join(' ');
  return `${name} · ${style}`;
};

export { SARVAM_V4_VOICES, displayName };
export default SARVAM_V4_VOICES;
