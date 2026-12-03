/**
 * Explicit opt-in safety gate for development labs that must not contact
 * WhatsApp or Telegram. Normal Client behavior is unchanged unless enabled.
 */
export function externalChannelsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HELENA_LAB_DISABLE_EXTERNAL_CHANNELS === "1";
}
