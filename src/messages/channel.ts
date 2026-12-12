const CHANNEL_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;

export function validateChannel(channel: string, maxLength: number): string {
  const trimmed = channel.trim();
  if (!trimmed || trimmed.length > maxLength || !CHANNEL_REGEX.test(trimmed)) {
    throw new Error(`Invalid channel name "${channel}". Allowed: 1-${maxLength} chars [a-zA-Z0-9._-].`);
  }
  return trimmed;
}
