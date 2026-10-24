// Make a VAPID key pair for train alarms, then store it on Fly:
//   npx tsx server/src/vapid-keys.ts
import { generateVapidKeys } from './push.ts';

const k = generateVapidKeys();
console.log(`fly secrets set VAPID_PUBLIC_KEY=${k.publicKey} VAPID_PRIVATE_KEY=${k.privateKey}`);
