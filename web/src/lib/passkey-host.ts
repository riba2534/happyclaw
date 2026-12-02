/**
 * Why this page cannot use passkeys, or null when it can. WebAuthn needs a
 * secure context and browser support, and its RP ID must be a domain, so an
 * IPv4 or IPv6 literal (127.0.0.1 included) never works, even over HTTPS.
 */
export function passkeyUnavailableReason():
  | 'ip_host'
  | 'insecure'
  | 'unsupported'
  | null {
  if (typeof window === 'undefined') return 'unsupported';
  if (isIpHost(window.location.hostname)) return 'ip_host';
  if (!window.isSecureContext) return 'insecure';
  if (typeof window.PublicKeyCredential !== 'function') return 'unsupported';
  return null;
}

function isIpHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}
