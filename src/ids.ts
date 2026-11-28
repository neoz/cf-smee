const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function newChannelId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function isChannelId(s: string): boolean {
  return ID_PATTERN.test(s);
}
