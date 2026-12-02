# Spillway Live Activity relay

This independent Cloudflare Worker follows the RX Ledger relay's ES256 signing and gateway pattern. The paired desktop sends only the activity token, delivery environment and selected quota readings. The token authorizes delivery to that individual activity. The Worker fixes the APNs topic and update event, limits payload size and rate-limits senders by IP.

Deploy the Spillway Worker from this directory with Wrangler (`wrangler deploy`), which binds the custom domain `spillway.cujuju.foo` (`https://spillway.cujuju.foo/v1/activity`). Set Worker secrets `APNS_KEY_P8`, `APNS_KEY_ID` and `APNS_TEAM_ID` using Wrangler's secret prompt. Use an APNs key authorized for the Spillway bundle (`com.cujuju.spillway`) and enable Push Notifications for the iPhone app identifier and provisioning profile. Debug iPhone builds target the APNs sandbox and distributed builds target production.

Desktops default to `https://spillway.cujuju.foo/v1/activity`, configurable in Settings → Mobile (or overridden with `SPILLWAY_ACTIVITY_RELAY_URL`).

The Worker serves Apple's app association at `/.well-known/apple-app-site-association` and browser instructions at `/pair`. The HTTP request omits the Universal Link fragment containing the pairing code.

Verify delivery on a paired, signed iPhone by starting a Live Activity, locking the device and changing a selected provider's quota. Apple schedules low-priority delivery. Desktop mobile access must stay enabled. The desktop keeps registrations across restarts until they expire (8 hours) or the phone is unpaired, and logs each registration and delivery to `live-activity.log` in its data folder.

When iOS ends an activity (8-hour limit, swipe-away, or a 410 from APNs), the desktop sends a push-to-start (`start: true`) with the phone's start token, and the app registers the new activity's update token. iOS asks twice ("Allow", then "Always Allow") on the first push-started activities and issues no update token until the user answers. "End Live Activity" in the app sends `{"end":true}`, which stops restarts.

Each start carries `origin` (the phone's ID for the desktop, from its registration) in the activity's attributes. The app keeps only starts from the desktop it is bound to; it ends any other and sends that desktop `{"end":true}` when it can reach it. A start the phone never registers within the 8-hour lifetime is dropped, not retried. Residual: if the user leaves the first "Allow" prompt unanswered for 8 hours, restarts stop until they start the activity in the app again.
