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
    // Hoppa över push tills variabler och Apple Dev-certifikat är på plats
    return { skipped: true, reason: "push_not_configured" };
  }

  // TODO: Koppla APNs-klient här när certifikat/nycklar är klara
  console.log("Push queued:", { userId, title, body, data });
  return { skipped: false, queued: true };
}
