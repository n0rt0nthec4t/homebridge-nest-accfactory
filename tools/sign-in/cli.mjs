// Standalone cross-platform sign-in CLI
// Part of homebridge-nest-accfactory
//
// Presents one sign-in attempt at a time in a terminal and prints the
// resulting credentials to stdout for the user to paste into plugin config.
//
// Usage:
//   node cli.mjs            interactive sign-in
//   node cli.mjs --url-only print the presentation URL and exit
//   node cli.mjs --check    validate bundled context and schema offline
//
// Ownership:
// - The process owns exactly one session; the session owns attempt state
// - Failure output is limited to fixed codes so URLs, codes and tokens never
//   reach the terminal through error text
//
// Code version 2026.12.13
'use strict';

// Define node.js modules
import readline from 'node:readline/promises';

// Define our modules
import { createSignInSession, SignInError, SignInErrorCode } from './sign-in.mjs';
import { loadRuntime } from './engine.mjs';

// Define constants
const PRESENTATION_HELP = [
  'Open this URL in a plain Private / Incognito desktop browser window (no browser flags or UA overrides needed).',
  'After signing in and completing 2FA, the browser will block the com.google.sso.* redirect while staying on Google.',
  'Note: DevTools Console paste-back is for development and testing only; the final user-facing callback handoff',
  'remains unresolved (see README.md). Open DevTools Console (F12), copy the single blocked-navigation line',
  '(e.g. "Failed to launch ..." or "Prevented navigation to ..."), and paste it below.',
].join('\n');

async function runCheck() {
  await loadRuntime();
  console.log('Sign-in context, iOSGuard schema and worker permission runtime OK. No Google requests made.');
}

async function runSignIn(urlOnly) {
  let session = createSignInSession({});
  let started = await session.start();
  console.log('');
  console.log(started.authUrl);
  console.log('');
  if (urlOnly === true) {
    return;
  }
  console.log(PRESENTATION_HELP);
  console.log('');
  let rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let pasted = '';
  try {
    pasted = await rl.question('Paste the final URL or code: ');
  } finally {
    rl.close();
  }
  let account = await session.complete(pasted.trim(), started.sessionId);
  console.log('');
  console.log('Sign-in succeeded.');
  console.log('Refresh token: ' + account.refreshToken);
  console.log('Device ID: ' + account.deviceId);
}

async function main() {
  let args = process.argv.slice(2);
  if (args.includes('--check') === true) {
    await runCheck();
    return;
  }
  await runSignIn(args.includes('--url-only') === true);
}

main().then(() => {
  process.exitCode = 0;
}).catch((error) => {
  if (error instanceof SignInError) {
    console.error('Sign-in failed: ' + error.code);
    if (error.code === SignInErrorCode.CALLBACK) {
      console.error('The pasted value was not a valid callback. Make sure it is the complete address-bar URL.');
    }
  } else {
    console.error('Sign-in failed unexpectedly.');
  }
  process.exitCode = 1;
});
