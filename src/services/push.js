export function isPushConfigured() {
  return (
    process.env.PUSH_ENABLED === "true" &&
    Boolean(process.env.APNS_KEY_ID) &&
    Boolean(process.env.APNS_TEAM_ID) &&
    Boolean(process.env.APNS_BUNDLE_ID)
  );
}

export async function sendPushNotification({ userId, title, body, data = {} }) {
  if (!isPushConfigured()) {
    return { skipped: true, reason: "push_not_configured" };
  }

  console.log("[Push] Queued notification:", { userId, title, body, data });
  return { skipped: false, queued: true };
}
