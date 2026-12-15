/**
 * Stand-in for `@deepseek-ai/dsh-session-store`.
 *
 * `appendPluginRecord` is the only thing the plugin writes to the host, so the
 * stub records the call in `globalThis.__NS_RECORDS`, where the tests read it
 * back without having to understand a session log.
 */
globalThis.__NS_RECORDS ??= [];

export const appendPluginRecord = (session, type, data) => {
  const record = { session: session.id, type, ...data };
  globalThis.__NS_RECORDS.push(record);
  // The real function appends to the session log; mirroring that keeps any
  // future code that counts log entries honest.
  session.log ??= [];
  session.log.push({ type, data: record });
  return record;
};
