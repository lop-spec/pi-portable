const configured = globalThis.process?.env?.PI_BACKGROUND_BROKER_URL || 'http://127.0.0.1:18773';
const url = new URL(configured);
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
  throw new Error('Only an explicit loopback background broker is supported');
export const backgroundConfig = Object.freeze({
  baseUrl: url.origin,
  extensionId: 'mmlmfjhmonkocbjadbfplnigmagldckm',
  protocol: 1,
});
