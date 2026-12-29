/** The reader's address as Vercel saw it, or null when there is none. */
export function clientIp(headers: Headers): string | null {
  const ip = headers.get('x-real-ip') ?? headers.get('x-forwarded-for')?.split(',')[0];
  return ip?.trim() || null;
}
