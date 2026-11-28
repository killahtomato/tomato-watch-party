export function encodeMovieToken(movie) {
  const bytes = new TextEncoder().encode(String(movie));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return 'm_' + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeMovieToken(token) {
  if (typeof token !== 'string' || !token.startsWith('m_')) return null;
  const base64 = token.slice(2).replace(/-/g, '+').replace(/_/g, '/');
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}
