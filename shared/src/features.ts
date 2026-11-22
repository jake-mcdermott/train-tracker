/**
 * Features switched on or off for the whole app (map, panels and server).
 *
 * ALERTS: "Alert me" on a train (push notifications at 20/15/10/5 min, due,
 * arrived, left). Off until there's a native app: web push is too patchy (on an
 * iPhone it needs the Home Screen app; some browsers block it; a plain tab only
 * alerts while it's open), and a half-working alert is worse than none. The code
 * all stays (stages and wording in alarmStages.ts, the server's Alarms): set this
 * to true to bring it back.
 */
export const ALERTS = false;
