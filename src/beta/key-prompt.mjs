// @ts-check
// Mosaic's own prompt for a provider API key when no terminal is attached, for
// example when a coding chat runs `mosaic worker add kimi --yes` for the owner.
// The owner types the key into a macOS dialog drawn by the system, not by chat
// text, so the key never passes through the chat, the model, the command line,
// logs or errors. It goes straight to the existing private key store.
//
// Callers only ever learn one of three outcomes: saved, cancelled or timed_out.
import {spawn} from 'node:child_process';

export const KEY_PROMPT_SECONDS = 300;
const OSASCRIPT = '/usr/bin/osascript';
const MAX_KEY = 4096;

/** @typedef {{status: 'entered', key: string} | {status: 'cancelled'} | {status: 'timed_out'}} DialogAnswer */
/** @typedef {{status: 'saved' | 'cancelled' | 'timed_out'}} KeyPromptResult */

// The key comes back on the dialog's stdout pipe only. The message and timeout
// are the only arguments, so the key is never on a command line. Errors are
// thrown without any of the dialog's output.
/**
 * @param {string} message
 * @param {{seconds?: number, signal?: AbortSignal, spawnImpl?: typeof spawn}} [options]
 * @returns {Promise<DialogAnswer>}
 */
export function macKeyDialog(message, {seconds = KEY_PROMPT_SECONDS, signal, spawnImpl = spawn} = {}) {
  const script = [
    'on run argv',
    'set answer to display dialog (item 1 of argv) with title "Mosaic" default answer "" with hidden answer buttons {"Cancel", "Save key"} default button "Save key" cancel button "Cancel" giving up after ((item 2 of argv) as integer) with icon note',
    'if gave up of answer then return "T"',
    'return "K" & (text returned of answer)',
    'end run',
  ].join('\n');
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0,
      settled = false;
    const child = spawnImpl(OSASCRIPT, ['-e', script, message, String(seconds)], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const done = (/** @type {() => void} */ settle) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      chunks.length = 0;
      settle();
    };
    const stop = () => {
      child.kill();
      done(() => resolve({status: 'timed_out'}));
    };
    // The dialog gives up by itself; this only covers a dialog that never returns.
    const timer = setTimeout(stop, (seconds + 15) * 1000);
    timer.unref?.();
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, {once: true});
    child.stdout?.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_KEY + 2) {
        child.kill();
        done(() => reject(Error('The key entered in Mosaic’s prompt is too long. Nothing was saved.')));
      } else chunks.push(chunk);
    });
    child.on('error', () =>
      done(() =>
        reject(
          Error('Mosaic could not open its key prompt on this Mac. Run the command in Terminal instead.'),
        ),
      ),
    );
    child.on('close', code => {
      const out = Buffer.concat(chunks)
        .toString('utf8')
        .replace(/\r?\n$/, '');
      done(() => {
        if (code === 0 && out === 'T') resolve({status: 'timed_out'});
        else if (code === 0 && out.startsWith('K')) resolve({status: 'entered', key: out.slice(1)});
        // Cancel ends osascript with status 1 (user canceled, -128).
        else if (code === 1) resolve({status: 'cancelled'});
        else
          reject(
            Error('Mosaic could not open its key prompt on this Mac. Run the command in Terminal instead.'),
          );
      });
    });
  });
}

// An error from saving must never carry the key, even if a lower layer put it
// in a message. Only a redacted message survives; the stack and cause do not.
function keyFreeError(/** @type {unknown} */ error, /** @type {string} */ key) {
  const text = String(/** @type {any} */ (error)?.message ?? error ?? 'unknown error');
  const message = key ? text.split(key).join('[hidden key]') : text;
  return Error('Mosaic could not save the key: ' + message.slice(0, 300));
}

/**
 * Ask for a key in Mosaic's own dialog and hand it straight to `save`.
 * Resolves only {status}; the key never leaves this function except into `save`.
 * @param {{message: string, dialog: (message: string, options: {seconds: number, signal?: AbortSignal}) => Promise<DialogAnswer>, save: (key: string) => Promise<unknown>, seconds?: number, signal?: AbortSignal}} options
 * @returns {Promise<KeyPromptResult>}
 */
export async function promptAndSaveKey({message, dialog, save, seconds = KEY_PROMPT_SECONDS, signal}) {
  let answer;
  try {
    answer = await dialog(message, {seconds, signal});
  } catch (error) {
    // Dialog failures are described by Mosaic, never by the dialog's output.
    throw Error(
      String(/** @type {any} */ (error)?.message ?? '').startsWith('Mosaic ')
        ? /** @type {any} */ (error).message
        : 'Mosaic could not open its key prompt. Nothing was saved.',
    );
  }
  if (answer?.status === 'timed_out') return {status: 'timed_out'};
  if (answer?.status !== 'entered') return {status: 'cancelled'};
  const key = answer.key.trim();
  // An empty answer saves nothing; treat it like Cancel.
  if (!key) return {status: 'cancelled'};
  try {
    await save(key);
  } catch (error) {
    throw keyFreeError(error, key);
  }
  return {status: 'saved'};
}

// Whether `mosaic worker add` should use the dialog instead of a terminal prompt.
// Real Mac installs only; isolated (--home) installs never open pop-ups.
export const keyDialogAvailable = (/** @type {any} */ paths) =>
  !paths.isolated && process.platform === 'darwin';
export const hasTerminal = (/** @type {any} */ input, /** @type {any} */ output) =>
  !!input?.isTTY && !!output?.isTTY;
