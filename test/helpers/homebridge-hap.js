// Load Homebridge's own HAP and accessory class, including nested installs.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

let require = createRequire(import.meta.url);
let homebridgeRequire = createRequire(require.resolve('homebridge'));
export default homebridgeRequire('@homebridge/hap-nodejs');

// Load after HAP to avoid a require/ESM cycle on Node.js 22.13.0 with Homebridge 2.5.0.
export let { PlatformAccessory } = await import(new URL('./platformAccessory.js', pathToFileURL(require.resolve('homebridge'))));
