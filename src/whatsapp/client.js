/**
 * WhatsApp connection via Baileys.
 *
 * Baileys speaks WhatsApp's multi-device protocol directly rather than driving a
 * headless Chrome, which is why it needs ~100 MB instead of ~500 MB. Linking is
 * identical from the user's side: the same "Linked Devices" flow, either by QR or
 * by an 8-digit pairing code typed into the phone.
 *
 * The session lives in `.wwebjs_auth/` equivalent — see config.whatsapp.sessionPath.
 * Losing that folder means physically scanning again from the phone that owns the
 * number, so nothing here ever deletes it.
 */
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
/**
 * Baileys 7 is an ES module. Node can `require` one from 22.12 onward, and the
 * Railway build pins only "Node 22", not which 22 — so where require refuses,
 * it is loaded with import() on connect instead. Either way the same
 * namespace object comes back, so everything below reads it the same way.
 */
let baileys = null;
try {
  baileys = require('@whiskeysockets/baileys');
} catch (error) {
  if (!['ERR_REQUIRE_ESM', 'ERR_REQUIRE_ASYNC_MODULE'].includes(error.code)) throw error;
}

/** @returns {Promise<object>} the Baileys module, loading it if require could not */
async function loadBaileys() {
  if (!baileys) baileys = await import('@whiskeysockets/baileys');
  return baileys;
}
const crypto = require('crypto');
const pino = require('pino');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');

const { config } = require('../config');
const logger = require('../logger');
const { normalise, toMentionJids } = require('./messages');
const { fromJid: phoneFromJid } = require('../pipeline/phone');

/**
 * Reconnect backoff.
 *
 * Kept short deliberately. A message that arrives while we are disconnected is
 * gone — WhatsApp does not replay it once the gap is long enough — so waiting
 * politely between attempts costs leads. A 15s ceiling means the worst case is a
 * 15-second hole rather than a minute.
 */
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15_000;

/** After this long connected, treat the next drop as a fresh incident. */
const STABLE_AFTER_MS = 60_000;

/**
 * WhatsApp's answer to a client version it no longer accepts. Not one of
 * Baileys' DisconnectReason codes, so it is named here.
 */
const VERSION_REJECTED = 405;

/** How long a fetched WhatsApp Web version is trusted before asking again. */
const VERSION_TTL_MS = 6 * 3_600_000;

/** Last version fetched from WhatsApp Web: { version: number[], at: ms }. */
let webVersion = null;

/**
 * Held-message handover. After login WhatsApp announces how much it held for
 * this device ("offline preview") and sends it in batches, one per request.
 * Baileys 7.0.0-rc14 asks for exactly one batch of 100 and never again, so
 * when more than that was waiting WhatsApp never finishes the handover — and
 * live messages queue up behind it. Seen 27 Nov - 3 Dec 2026: "connected",
 * nothing live, each reconnect yielding one more chunk ("append"), and the
 * library's "handled N offline messages" line never printed.
 */
const OFFLINE_BATCH_SIZE = '100';
const OFFLINE_BATCH_INTERVAL_MS = 3_000;
/** A stop: 300 requests is 30,000 stanzas, far past any real backlog. */
const OFFLINE_BATCH_MAX_REQUESTS = 300;

/**
 * The WhatsApp Web version to connect as.
 *
 * Baileys ships with a fixed version, and WhatsApp stops accepting old ones
 * without notice. On 1-2 Dec 2026 the built-in 2.3000.1043857760 was refused
 * with a 405 on every connect, and the bot stayed offline for two days while
 * a fresh socket with the current version got a QR straight away. So ask
 * WhatsApp Web what is current; fall back to the built-in one only when that
 * cannot be reached, since connecting as an old version beats not trying.
 *
 * @param {Function} fetchLatestWaWebVersion - from Baileys
 * @returns {Promise<number[]|undefined>} undefined means "Baileys' default"
 */
async function currentWebVersion(fetchLatestWaWebVersion) {
  if (webVersion && Date.now() - webVersion.at < VERSION_TTL_MS) return webVersion.version;
  try {
    const result = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) });
    if (result?.isLatest && Array.isArray(result.version)) {
      if (webVersion?.version.join('.') !== result.version.join('.')) {
        logger.info(`Connecting as WhatsApp Web ${result.version.join('.')}`);
      }
      webVersion = { version: result.version, at: Date.now() };
      return webVersion.version;
    }
    logger.warn(`Could not read the current WhatsApp Web version: ${result?.error?.message || 'no version'}`);
  } catch (error) {
    logger.warn(`Could not read the current WhatsApp Web version: ${error.message}`);
  }
  // A stale fetched version is still newer than the built-in one.
  return webVersion?.version;
}

/**
 * Liveness watchdog.
 *
 * A Baileys socket can report "open" while silently receiving nothing — seen live
 * on 2026-08-06, when the bot sat "connected" for eleven minutes, missed a lead
 * entirely, and resumed the moment it was forced to reconnect. A clean disconnect
 * is recoverable; this is not, because nothing looks wrong.
 *
 * So the connection is probed rather than trusted.
 */
const WATCHDOG_INTERVAL_MS = 45_000;
const PROBE_TIMEOUT_MS = 15_000;
const FAILURES_BEFORE_RECONNECT = 2;

/** Sending guard (S3): a hard ceiling so a bug can never flood a group. */
/** Participant lists change rarely; one round trip per group per 10 minutes. */
const LID_CACHE_TTL_MS = 10 * 60_000;

const SEND_WINDOW_MS = 60_000;

/**
 * Sending guards (S3).
 *
 * There are two, because there are two different runaway risks and one number
 * cannot cover both.
 *
 * The dangerous one is talking to the same person in a loop — a bug answering
 * its own output, which is what S3 was written for. That is caught by the
 * per-chat cap, and caught quickly.
 *
 * The global cap exists so a bug cannot mass-message the whole address book and
 * get the number banned. It used to be 12 a minute for everything, which was
 * sized for a bot that only ever posted into one in-house group. Answering
 * customers is a different shape: two messages just to greet someone means six
 * new enquiries in a minute exhausted it, and every reply after that was
 * dropped — the customer got silence and only the log knew why. A campaign or
 * a busy morning would have hit that constantly.
 */
const SEND_MAX_PER_CHAT = 8;
const SEND_MAX_PER_WINDOW = 30;

/**
 * Whether a replayed message is recent enough to act on.
 *
 * WhatsApp marks redelivered traffic as history rather than as live, so this is
 * the question that decides whether a reconnect recovers the messages it missed
 * or throws them away. Everything downstream is keyed on wa_message_id, which is
 * UNIQUE everywhere it is stored, so acting twice on one message is already a
 * no-op — age is the only thing left worth checking.
 *
 * @param {number} timestamp - the message's WhatsApp timestamp, in seconds
 * @param {number} [now] - milliseconds, injectable for tests
 * @returns {boolean}
 */
function withinReplayWindow(timestamp, now = Date.now()) {
  if (!timestamp) return false;
  const ageMs = now - timestamp * 1000;
  // A timestamp in the future is a clock skew, not a stale message.
  if (ageMs < 0) return true;
  return ageMs <= config.whatsapp.replayMaxAgeHours * 3_600_000;
}

/**
 * Whether the connection has gone quiet in a way that means it is deaf.
 *
 * Pure, and takes the hour rather than reading a clock, because the whole point
 * is to be able to test "quiet at 3am is fine, quiet at 3pm is not" without
 * waiting for either.
 *
 * @param {{ lastMessageAt: number|null, now?: number, hour: number }} params
 * @returns {boolean}
 */
function soundsDeaf({ lastMessageAt, now = Date.now(), hour }) {
  // Nothing has ever arrived on this connection, so there is no gap to measure.
  if (!lastMessageAt) return false;

  const { silenceMinutes, activeFromHour, activeUntilHour } = config.whatsapp;
  if (hour < activeFromHour || hour >= activeUntilHour) return false;

  return now - lastMessageAt >= silenceMinutes * 60_000;
}

/** The hour of the day in the display timezone, 0-23. */
function hourNow() {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone, hour: '2-digit', hour12: false
  }).format(new Date()));
}

class WhatsAppClient extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.state = 'disconnected';
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.selfPhone = null;
    this.reconnectAttempts = 0;
    this.stopping = false;
    this.connectedAt = null;
    this.disconnectedAt = null;
    this.sendTimestamps = [];
    /** Message IDs we sent ourselves, so we can ignore them (S1). */
    this.ownMessageIds = new Set();
    /** groupId -> { map: Map<lid, e164>, at: number } — see resolveLids(). */
    this.lidCache = new Map();
    this.watchdog = null;
    this.probeFailures = 0;
    /**
     * When WhatsApp last handed us anything at all, live or replayed.
     *
     * This is the only honest measure of whether the connection is working. The
     * socket's own health says nothing: it answered every probe for five hours
     * on 2026-09-19 while delivering not one message.
     */
    this.lastMessageAt = null;
    /** Set while a history replay is in flight, so it is not requested twice. */
    this.recovering = false;
  }

  /**
   * Whether a chat is the number talking to itself (its own LID or phone).
   * WhatsApp syncs a steady stream of those between the phone and its linked
   * devices — every few seconds on 22 Nov 2026 — and none is a conversation.
   */
  isSelfChat(chatId) {
    const user = (jid) => String(jid || '').split('@')[0].split(':')[0];
    const id = user(chatId);
    return Boolean(id) && (id === user(this.sock?.user?.id) || id === user(this.sock?.user?.lid));
  }

  get connected() {
    return this.state === 'connected';
  }

  status() {
    return {
      state: this.state,
      connected: this.connected,
      selfPhone: this.selfPhone,
      qr: this.state === 'awaiting_scan' ? this.qrDataUrl : null,
      pairingCode: this.state === 'awaiting_scan' ? this.pairingCode : null,
      // What "connected" alone cannot tell you. A socket can report connected
      // for hours while delivering nothing, and until this was on screen the
      // only way to find out was for someone to message the bot and wait.
      lastMessageAt: this.lastMessageAt ? new Date(this.lastMessageAt).toISOString() : null,
      quietForSeconds: this.lastMessageAt
        ? Math.round((Date.now() - this.lastMessageAt) / 1000)
        : null
    };
  }

  /**
   * Connect, restoring the saved session if there is one.
   * @param {{ pairingPhone?: string }} [options] - request an 8-digit pairing code
   *   for this number instead of showing a QR. Digits only, with country code.
   */
  async connect(options = {}) {
    this.stopping = false;
    fs.mkdirSync(config.whatsapp.sessionPath, { recursive: true });

    const {
      default: makeWASocket, useMultiFileAuthState, Browsers, fetchLatestWaWebVersion
    } = await loadBaileys();
    const { state, saveCreds } = await useMultiFileAuthState(config.whatsapp.sessionPath);
    const version = await currentWebVersion(fetchLatestWaWebVersion);

    // `registered` alone is not a reliable answer to "are we already linked?".
    // Baileys sets it during pairing-code registration but leaves it false for a
    // session linked by QR, so a perfectly good restored session reported no
    // session at all: the log said "link the number to continue" and the panel
    // showed a QR, three seconds before connecting normally. That invites
    // someone to scan again "to be safe" — which links a SECOND device, and two
    // devices on one number both answer every message.
    //
    // `me.id` is written once a number is linked and persists with the session,
    // so it answers the question both paths agree on.
    const hasSession = Boolean(state.creds?.me?.id || state.creds?.registered);

    this.sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      // Baileys is chatty at info level; our own logger reports what matters.
      logger: pino({ level: config.whatsapp.libLogLevel }),
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,      // never appear "online" as a side effect
      // Normally off: we only care about messages from now on, and a full sync
      // is a large, slow download of conversations that were handled long ago.
      // Switchable without a deploy because it is the one lever that asks
      // WhatsApp to hand back chats we never recorded — the recovery for an
      // outage that has already ended. Turn it on, restart, let the history
      // land, turn it off again.
      syncFullHistory: config.whatsapp.syncFullHistory,
      generateHighQualityLinkPreview: false,
      // When a message will not decrypt ("Bad MAC", "messages into the
      // future"), start a fresh encryption session with that sender instead
      // of failing every message from them for good. Baileys 6 had no such
      // repair: on 22 Nov 2026 a link scanned at 15:26 was failing every
      // message by 15:29 and stayed that way. The default in 7; stated here
      // because it is the reason for the upgrade.
      enableAutoSessionRecreation: true
    });

    this.sock.ev.on('creds.update', saveCreds);
    this.sock.ev.on('connection.update', (u) => this.onConnectionUpdate(u, options));
    this.sock.ev.on('messages.upsert', (u) => this.onMessages(u));

    this.drainOffline(this.sock);

    // History requested via fetchMessageHistory comes back here, not as a normal
    // message event.
    this.sock.ev.on('messaging-history.set', (payload) => this.onHistory(payload));

    // Pairing code must be requested after the socket exists but before scanning.
    if (!hasSession && options.pairingPhone) {
      // Baileys needs a moment before the request will succeed.
      setTimeout(() => this.requestPairingCode(options.pairingPhone), 3000);
    }

    this.state = hasSession ? 'connecting' : 'awaiting_scan';

    if (!hasSession) {
      logger.info('No saved session — link the number to continue');
    } else if (this.reconnectAttempts === 0) {
      logger.info('Restoring saved WhatsApp session');
    }
    // A reconnect is silent here; onConnectionUpdate reports the outcome.
  }

  /**
   * Ask WhatsApp for an 8-digit code to type into the phone. Easier than a QR
   * when the phone and the server are not in the same room.
   * @param {string} phoneNumber - digits with country code, e.g. 919876543210
   */
  async requestPairingCode(phoneNumber) {
    try {
      const digits = String(phoneNumber).replace(/\D/g, '');
      const code = await this.sock.requestPairingCode(digits);
      this.pairingCode = code;
      logger.info(`Pairing code: ${code.match(/.{1,4}/g).join('-')}`);
      logger.info('On the phone: WhatsApp > Linked Devices > Link a Device > Link with phone number');
      this.emit('status', this.status());
    } catch (error) {
      logger.error(`Could not get a pairing code: ${error.message}`);
    }
  }

  /** @private */
  async onConnectionUpdate(update, options) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      this.state = 'awaiting_scan';
      this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 }).catch(() => null);
      if (!this.pairingCode) qrcodeTerminal.generate(qr, { small: true });
      this.emit('status', this.status());
    }

    if (connection === 'open') {
      const wasReconnecting = this.reconnectAttempts > 0;
      const gapMs = this.disconnectedAt ? Date.now() - this.disconnectedAt : 0;

      this.state = 'connected';
      this.qrDataUrl = null;
      this.pairingCode = null;
      this.reconnectAttempts = 0;
      this.connectedAt = Date.now();
      this.disconnectedAt = null;
      this.selfPhone = this.sock.user?.id?.split(':')[0] || null;
      // A fresh connection has heard nothing yet through no fault of its own,
      // so the silence clock starts here. Without this a reconnect inherits the
      // old gap and declares itself deaf the moment the watchdog first runs.
      this.lastMessageAt = Date.now();

      this.startWatchdog();
      this.declareActive().catch(() => {});

      if (wasReconnecting) {
        // Any reconnect means a window where messages could have been pushed to a
        // dead line. Ask the phone to replay rather than hoping there was nothing.
        this.emit('gap', { seconds: Math.round(gapMs / 1000) });
      }

      if (wasReconnecting) {
        const seconds = Math.round(gapMs / 1000);
        // A long gap is where leads go missing, so say so plainly rather than
        // reporting a reconnect as if nothing happened.
        const report = seconds > 30 ? logger.warn : logger.info;
        report(`WhatsApp reconnected after ${seconds}s offline`);
        if (seconds > 30) {
          logger.warn('Messages sent during that gap may not have been received.');
        }
      } else {
        logger.info(`WhatsApp connected as ${this.selfPhone}`);
      }
      this.emit('status', this.status());
      this.emit('ready');
      return;
    }

    if (connection === 'close') {
      this.stopWatchdog();
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === baileys.DisconnectReason.loggedOut;

      this.state = loggedOut ? 'logged_out' : 'disconnected';
      this.emit('status', this.status());

      if (loggedOut) {
        // The session is dead. We deliberately do NOT delete the folder — that is
        // the user's decision, and deleting it is what forces a physical rescan.
        logger.error('WhatsApp logged out. The number must be linked again.');
        logger.error(`Session folder left intact at ${config.whatsapp.sessionPath}`);
        return;
      }

      if (this.stopping) return;

      if (!this.disconnectedAt) this.disconnectedAt = Date.now();

      // A drop after a long healthy stretch is a new incident, not a continuing
      // failure — restarting the backoff keeps the common case fast.
      if (this.connectedAt && Date.now() - this.connectedAt > STABLE_AFTER_MS) {
        this.reconnectAttempts = 0;
      }
      // Only the drop that ends a connection counts as a fresh incident. Left
      // set, every failed attempt afterwards also looked like "a drop after a
      // long healthy stretch", the backoff reset each time, and on 1 Dec 2026
      // the bot retried every second — about 1,000 attempts an hour.
      this.connectedAt = null;

      if (statusCode === VERSION_REJECTED) {
        // Ask WhatsApp Web again next time rather than retrying a version it
        // has just refused.
        webVersion = null;
        logger.error('WhatsApp refused this client version (405) — fetching the '
          + 'current WhatsApp Web version before the next attempt.');
      }

      this.reconnectAttempts += 1;
      const delay = Math.min(
        RECONNECT_BASE_MS * 2 ** (this.reconnectAttempts - 1),
        RECONNECT_MAX_MS
      );
      logger.warn(`Disconnected (${statusCode ?? 'unknown'}) — reconnecting in ${Math.round(delay / 1000)}s`);
      this.emit('disconnected', { statusCode, attempt: this.reconnectAttempts });
      setTimeout(() => this.connect(options).catch((e) => logger.error(e.message)), delay);
    }
  }

  /**
   * Start over with a fresh QR after WhatsApp ended the session.
   *
   * The standing rule is that nothing in this codebase touches the session
   * directory, because deleting it is what forces a physical rescan. This is the
   * one deliberate exception, and it is narrow:
   *
   *   - It refuses unless WhatsApp itself has declared the session dead
   *     (`logged_out`). Credentials that still work are never touched.
   *   - It ARCHIVES rather than deletes, so a session moved aside by mistake can
   *     be moved back by hand.
   *   - It only runs when a signed-in operator asks for it in the panel.
   *
   * Without this the panel was a dead end: it said "restart the bot to link
   * again", which needs the hosting dashboard, so whoever was standing there
   * with the phone could not act on it.
   *
   * @returns {Promise<{ archivedTo: string|null }>}
   */
  async relink() {
    if (this.state !== 'logged_out') {
      throw new Error(
        `Refusing to relink while the session is "${this.state}". `
        + 'This is only for a session WhatsApp has already ended.'
      );
    }

    const sessionPath = config.whatsapp.sessionPath;
    let archivedTo = null;

    if (fs.existsSync(sessionPath)) {
      archivedTo = `${sessionPath}.dead-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.renameSync(sessionPath, archivedTo);
      logger.warn(`Dead session archived to ${archivedTo}`);
    }

    try {
      await this.sock?.end?.();
    } catch {
      // The socket is already dead — that is the situation we are recovering from.
    }

    this.state = 'disconnected';
    this.reconnectAttempts = 0;
    logger.info('Starting a fresh session — scan the new QR to link a number');

    await this.connect({});
    return { archivedTo };
  }

  /**
   * Unlink this device from WhatsApp, from our side.
   *
   * The same thing as tapping "Log out" on the device under Linked Devices on
   * the phone. It exists because a session can break while still logging in
   * fine: on 24 Sep 2026 the keys fell out of step with WhatsApp's, every
   * incoming message failed to decrypt, and the socket kept reporting
   * "connected" — so relink(), which only opens once WhatsApp ends the session,
   * could never be reached from the panel. Finding the right entry in the
   * phone's device list was the only way out, and it was easy to get wrong.
   *
   * It touches nothing on disk. WhatsApp answers with loggedOut, the close
   * handler moves the state to `logged_out`, and relink() — with its own terms
   * unchanged — is what then archives the session and shows a new QR.
   *
   * Only while connected: the request has to reach WhatsApp to mean anything,
   * and marking a session dead locally while it is still linked on WhatsApp's
   * side would leave a second device attached to the number.
   *
   * @returns {Promise<void>}
   */
  async logout() {
    if (this.state !== 'connected' || !this.sock) {
      throw new Error(
        `Refusing to log out while the session is "${this.state}". `
        + 'Logging out needs a live connection to reach WhatsApp.'
      );
    }

    logger.warn('Logging this device out of WhatsApp at the operator\'s request');
    await this.sock.logout('Logged out from the admin panel');

    // The close event says the same thing, but not necessarily before the panel
    // asks again, and a button that seems to do nothing gets pressed twice.
    this.state = 'logged_out';
    this.stopWatchdog();
    this.emit('status', this.status());
  }

  /**
   * Ask the phone to replay recent messages for a group.
   *
   * This is the recovery for a gap. WhatsApp will not tell us what we missed, but
   * the primary phone still holds every message, and a linked device can request
   * history from it. Replaying is safe because leads.wa_message_id is UNIQUE — a
   * message already handled is silently ignored.
   *
   * @param {{ waGroupId: string, lastMessageId: string|null,
   *           lastMessageTs: number|null, lastFromMe: boolean }} group
   * @param {number} [count]
   */
  async requestHistory(group, count = 50) {
    if (!this.connected || !group?.lastMessageId) return false;

    try {
      await this.sock.fetchMessageHistory(
        count,
        { remoteJid: group.waGroupId, id: group.lastMessageId, fromMe: Boolean(group.lastFromMe) },
        group.lastMessageTs
      );
      logger.info(`Requested replay of up to ${count} messages for ${group.waGroupId}`);
      return true;
    } catch (error) {
      logger.warn(`Could not request history: ${error.message}`);
      return false;
    }
  }

  /**
   * Handle a replayed batch. Each message goes through the same path as a live
   * one, so nothing is treated specially — deduplication does the rest.
   * @private
   */
  onHistory({ messages }) {
    if (!messages?.length) return;

    this.lastMessageAt = Date.now();

    let considered = 0;
    let stale = 0;

    for (const raw of messages) {
      const message = normalise(raw);
      if (!message) continue;
      if (message.fromMe || this.ownMessageIds.has(message.id)) continue;

      // Direct messages used to be dropped here, so this path only ever
      // recovered groups. That made it useless to the one deployment that has
      // no groups: when the connection went deaf on 2026-09-19, the history
      // WhatsApp offered back contained the missing conversations and we
      // declined all of them. A DM is recoverable for exactly the same reason
      // a group message is — wa_message_id is UNIQUE, so replaying one we
      // already hold changes nothing.
      if (!withinReplayWindow(message.timestamp)) {
        stale += 1;
        continue;
      }

      // Marks this as recovered rather than live. The pipeline records it in
      // full — database, CRM lead, conversation — but does not answer it: a
      // greeting arriving hours after someone wrote reads worse than silence,
      // and a person who has been waiting that long deserves a human.
      message.replayed = true;

      considered += 1;
      this.prepareAndEmit(message, raw).catch((error) =>
        logger.error(`Replayed message ${message.id} failed: ${error.message}`));
    }

    if (considered || stale) {
      logger.info(`History offered ${messages.length} message(s): `
        + `${considered} recovered, ${stale} too old to act on.`);
    }
  }

  /**
   * Probe the connection periodically and force a reconnect if it has gone quiet.
   * @private
   */
  startWatchdog() {
    if (this.watchdog) return;
    this.probeFailures = 0;

    this.watchdog = setInterval(async () => {
      if (this.state !== 'connected' || !this.sock) return;

      // Checked before the probe, because the probe cannot see this failure.
      // A deaf socket answers every ping perfectly; the only thing it does not
      // do is deliver messages, so a long working-hours silence is the symptom.
      if (soundsDeaf({ lastMessageAt: this.lastMessageAt, hour: hourNow() })) {
        const quietFor = Math.round((Date.now() - this.lastMessageAt) / 60_000);
        logger.error(`Nothing received for ${quietFor} minutes during working `
          + 'hours — the connection answers but may not be delivering. Reconnecting.');
        // Moved forward so a reconnect that does not restore delivery waits a
        // full silence window before trying again, rather than looping.
        this.lastMessageAt = Date.now();
        this.forceReconnect();
        return;
      }

      try {
        // A real round trip to WhatsApp. If the socket is a zombie this hangs,
        // which the timeout turns into a failure.
        await Promise.race([
          this.sock.query({
            tag: 'iq',
            attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
            content: [{ tag: 'ping', attrs: {} }]
          }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('probe timed out')), PROBE_TIMEOUT_MS))
        ]);
        this.probeFailures = 0;
      } catch (error) {
        this.probeFailures += 1;
        logger.warn(`Connection probe failed (${this.probeFailures}/`
          + `${FAILURES_BEFORE_RECONNECT}): ${error.message}`);

        if (this.probeFailures >= FAILURES_BEFORE_RECONNECT) {
          logger.error('Connection is alive but not responding — forcing a reconnect.');
          logger.error('Messages during this period may have been missed.');
          this.probeFailures = 0;
          this.forceReconnect();
        }
      }
    }, WATCHDOG_INTERVAL_MS);

    this.watchdog.unref?.();
  }

  /** @private */
  stopWatchdog() {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  /**
   * Drop the socket so the normal reconnect path takes over.
   * @private
   */
  /**
   * Keep asking WhatsApp for the next batch of held messages until it says
   * the handover is complete. See OFFLINE_BATCH_SIZE for why Baileys' single
   * request is not enough. WhatsApp Web asks again after each batch; asking
   * on a timer instead is cruder but equivalent, and a request after the end
   * is simply ignored.
   *
   * @param {object} sock - the socket this applies to; a replaced socket stops
   * @private
   */
  drainOffline(sock) {
    let finished = false;
    let requests = 0;

    sock.ev.on('connection.update', (update) => {
      if (update.connection === 'close') finished = true;
      if (update.receivedPendingNotifications && !finished) {
        finished = true;
        logger.info('WhatsApp finished handing over held messages'
          + (requests ? ` (after ${requests} extra batch request(s))` : '')
          + ' — live messages flow from here.');
      }
    });

    const askForMore = async () => {
      if (finished || sock !== this.sock) return;
      if (requests >= OFFLINE_BATCH_MAX_REQUESTS) {
        logger.error(`WhatsApp is still handing over held messages after ${requests} `
          + 'batch requests — live messages may be stuck behind them. Restart the bot.');
        return;
      }
      requests += 1;
      try {
        await sock.sendNode({
          tag: 'ib',
          attrs: {},
          content: [{ tag: 'offline_batch', attrs: { count: OFFLINE_BATCH_SIZE } }]
        });
      } catch (error) {
        logger.warn(`Could not ask WhatsApp for more held messages: ${error.message}`);
        return;
      }
      setTimeout(() => askForMore().catch(() => {}), OFFLINE_BATCH_INTERVAL_MS);
    };

    // Baileys answers the preview with the first request; ours follow it.
    sock.ws.on('CB:ib,,offline_preview', () => {
      logger.info('WhatsApp is handing over messages it held while the bot was away');
      setTimeout(() => askForMore().catch(() => {}), OFFLINE_BATCH_INTERVAL_MS);
    });
  }

  /**
   * Tell WhatsApp this device is active, so it pushes live messages to it.
   *
   * A linked device that has not said this is treated as passive: WhatsApp
   * keeps its messages and hands them over at the next login instead. Baileys
   * sends it during login, but in the same try block as a pre-key upload, so a
   * failure there skips it and is reported only to Baileys' own logger, which
   * we run silent. That fits 27 Nov - 3 Dec 2026 exactly: "connected", a test
   * message double-ticked and never arrived, and every reconnect delivered a
   * backlog as "append" before going quiet again. Sending it once more is what
   * WhatsApp Web does on every login, so repeating it is harmless.
   *
   * @private
   */
  async declareActive() {
    const sock = this.sock;
    if (!sock) return;
    try {
      await Promise.race([
        sock.query({
          tag: 'iq',
          attrs: { to: '@s.whatsapp.net', xmlns: 'passive', type: 'set' },
          content: [{ tag: 'active', attrs: {} }]
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('timed out')), PROBE_TIMEOUT_MS))
      ]);
      logger.info('Told WhatsApp this device is active');
    } catch (error) {
      logger.error(`WhatsApp did not accept "device active": ${error.message}. `
        + 'Live messages may be held until the next reconnect.');
    }
  }

  forceReconnect() {
    try {
      this.sock?.end(new Error('watchdog: connection unresponsive'));
    } catch {
      // If ending it fails, the close handler still fires.
    }
  }

  /**
   * Translate LID identifiers to phone numbers.
   *
   * WhatsApp now addresses group members by an internal LID ("2807…@lid") rather
   * than by phone number, so a mention often carries no number at all. The group's
   * participant list maps the two, and is cached because it is one round trip per
   * group.
   *
   * @param {string} groupId
   * @param {string[]} lids
   * @returns {Promise<string[]>} E.164 numbers, in the order given
   */
  async resolveLids(groupId, lids) {
    if (!lids?.length) return [];

    let entry = this.lidCache.get(groupId);
    const stale = !entry || Date.now() - entry.at > LID_CACHE_TTL_MS;
    const missing = entry && lids.some((l) => !entry.map.has(l));

    // Refresh when stale, or when someone we have never seen is mentioned —
    // a new joiner must not be silently unresolvable.
    if (stale || missing) {
      try {
        const meta = await this.sock.groupMetadata(groupId);
        const map = new Map();
        for (const participant of meta.participants || []) {
          const lid = participant.lid || participant.id;
          // Baileys 7 gives the number as `phoneNumber`; 6 used `jid`.
          const e164 = phoneFromJid(participant.phoneNumber || participant.jid || participant.id);
          if (lid && e164) map.set(lid, e164);
        }
        entry = { map, at: Date.now() };
        this.lidCache.set(groupId, entry);
      } catch (error) {
        logger.warn(`Could not read participants for ${groupId}: ${error.message}`);
        if (!entry) return [];
      }
    }

    return lids.map((lid) => entry.map.get(lid)).filter(Boolean);
  }

  /** @private */
  onMessages({ messages, type }) {
    // Every batch is reported BEFORE any filtering, because a message dropped
    // below this line leaves no trace anywhere — no database row, no
    // skipped_messages entry, nothing. On 2026-09-19 the bot stopped answering
    // and the logs could not distinguish "WhatsApp never delivered it" from
    // "we received it and threw it away", which are the same silence and
    // completely different repairs.
    const senders = (messages || [])
      .map((m) => `${m?.key?.remoteJid || 'unknown'}${m?.key?.fromMe ? ' (ours)' : ''}`)
      .join(', ');
    logger.info(`WhatsApp delivered ${messages?.length || 0} message(s), type="${type}"`
      + (senders ? ` — ${senders}` : ''));

    // Anything at all means the line is alive. Recorded before the filtering
    // below, because a replayed batch proves the connection is working just as
    // well as a live one does.
    this.lastMessageAt = Date.now();

    // 'notify' is live traffic. 'append' is what WhatsApp hands back after a
    // gap — the messages it could not deliver while we were away.
    //
    // 'append' used to be discarded wholesale, on the reasoning that replaying
    // old messages would create leads for conversations long since handled.
    // That reasoning was wrong in the one case that mattered: every table
    // holding a wa_message_id has it UNIQUE, so a message already handled is
    // a no-op, and the only messages a replay can act on are the ones we never
    // saw. Discarding them meant a reconnect recovered nothing — on 2026-09-19
    // the recovery from a five-hour outage arrived as 23 replayed messages and
    // every one was thrown away, several of them customers.
    //
    // Age is the real limit, so age is what is checked, per message below.
    if (type !== 'notify' && type !== 'append') {
      logger.warn(`Ignored ${messages?.length || 0} message(s) of type "${type}" — `
        + 'only live and replayed messages reach the pipeline.');
      return;
    }

    let stale = 0;

    for (const raw of messages) {
      // Group messages go through the lead pipeline; DMs go through the AI
      // assistant (see index.js). Both are let through here now — only history
      // replay (onHistory, below) stays group-only, since that path exists
      // purely to recover missed leads after a reconnect gap.
      const message = normalise(raw);
      if (!message) {
        // A message shape we could not read at all. Rare, and previously
        // invisible: the loop simply skipped it.
        logger.warn('Could not read an incoming message from '
          + `${raw?.key?.remoteJid || 'unknown'} — skipped.`);
        continue;
      }

      // S1 — never react to our own output. Its replies contain no mention and no
      // phone number, and without this guard the bot can talk to itself.
      if (this.ownMessageIds.has(message.id)) {
        this.ownMessageIds.delete(message.id);
        continue;
      }

      // Sent from this number, but not by the bot: Meta's Business AI, or the
      // team typing on the Iconiq phone. Never acted on — only recorded, so the
      // conversation in our database and the CRM has both sides, and the
      // customer's "Pune" can be read as the answer to "Which city?".
      if (message.fromMe) {
        if (!message.isGroup && !this.isSelfChat(message.chatId)) {
          this.emit('own-message', message, raw);
        }
        continue;
      }

      // A replay reaching back further than the window is genuine history — the
      // sync that follows a fresh link, not a message we owe someone an answer
      // to. Answering those would restart conversations that ended weeks ago.
      if (type === 'append' && !withinReplayWindow(message.timestamp)) {
        stale += 1;
        continue;
      }

      // Resolve identities before handing the message on, so the pipeline only
      // ever sees phone numbers.
      this.prepareAndEmit(message, raw).catch((error) =>
        logger.error(`Failed to prepare message ${message.id}: ${error.message}`));
    }

    if (stale) {
      logger.info(`Skipped ${stale} replayed message(s) older than `
        + `${config.whatsapp.replayMaxAgeHours}h — history, not a missed reply.`);
    }
  }

  /**
   * Fill in phone numbers for LID-addressed mentions and senders, then emit.
   * @private
   */
  async prepareAndEmit(message, raw) {
    // A LID is resolved against a group's participant list, so this is only
    // possible in a group. Without the guard a direct chat asked for the
    // participants of group `null` and waited for that to time out — fifteen
    // seconds added to every DM before the customer's message was even looked
    // at, and a reply that arrived long after they had put the phone down.
    if (message.groupId) {
      if (message.pendingLids?.length) {
        const resolved = await this.resolveLids(message.groupId, message.pendingLids);
        message.mentions = [...new Set([...message.mentions, ...resolved])];
      }

      if (!message.senderPhone && message.senderIsLid) {
        const [sender] = await this.resolveLids(message.groupId, [message.senderJid]);
        if (sender) message.senderPhone = sender;
      }
    }

    // A direct chat addressed only by LID, with no number on the message. The
    // library keeps a LID -> number map learned from WhatsApp itself, so ask
    // it before treating the customer as anonymous — without a number there
    // is no lead, and in Nov 2026 such chats sat unanswered for days.
    if (!message.isGroup && !message.senderPnJid && String(message.chatId).endsWith('@lid')) {
      const pnJid = await this.phoneJidForLid(message.chatId);
      if (pnJid) message.senderPnJid = pnJid;
    }

    // raw is passed through so a reply can quote the message that triggered it.
    this.emit('message', message, raw);
  }

  /**
   * The phone JID WhatsApp has told the library a LID belongs to, or null.
   *
   * Capped at a few seconds: this sits in front of every reply to that chat,
   * and a lookup that hangs must cost a missing number, never a slow answer.
   *
   * @param {string} lid - e.g. "79955161551055@lid"
   * @returns {Promise<string|null>}
   * @private
   */
  async phoneJidForLid(lid) {
    const store = this.sock?.signalRepository?.lidMapping;
    if (!store?.getPNForLID) return null;
    try {
      const pn = await Promise.race([
        store.getPNForLID(lid),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000))
      ]);
      if (!pn || !String(pn).includes('@s.whatsapp.net')) return null;
      return (await loadBaileys()).jidNormalizedUser(pn);
    } catch (error) {
      logger.warn(`Could not look up the number for ${lid}: ${error.message}`);
      return null;
    }
  }

  /**
   * Whether another send is allowed inside the rate-limit window (S3).
   * @private
   */
  withinRateLimit(chatId) {
    const now = Date.now();
    // Entries are { at, chatId } so the same history answers both questions.
    this.sendTimestamps = this.sendTimestamps.filter((s) => now - s.at < SEND_WINDOW_MS);

    if (this.sendTimestamps.length >= SEND_MAX_PER_WINDOW) {
      return { ok: false, scope: 'everything', cap: SEND_MAX_PER_WINDOW };
    }

    if (chatId) {
      const forChat = this.sendTimestamps.filter((s) => s.chatId === chatId).length;
      if (forChat >= SEND_MAX_PER_CHAT) {
        return { ok: false, scope: 'this chat', cap: SEND_MAX_PER_CHAT };
      }
    }

    return { ok: true };
  }

  /**
   * Send a quoted reply into a group.
   *
   * Every bot message is a reply to the message that triggered it, so it is always
   * clear which lead is being discussed. Failure to send is logged and swallowed:
   * a send problem must never cost a lead.
   *
   * @param {{ groupId: string, text: string, quoteId?: string,
   *           quoteMessage?: object, mentions?: string[] }} params
   * @returns {Promise<boolean>} whether it was sent
   */
  async reply({ groupId, text, quoteMessage, mentions }) {
    if (!this.connected) {
      logger.warn('Not connected — reply skipped');
      return false;
    }

    const limit = this.withinRateLimit(groupId);
    if (!limit.ok) {
      // Loud, because silently dropping replies would look like the bot ignoring
      // people. Capture is unaffected.
      logger.error(`Send rate limit hit for ${limit.scope} (${limit.cap}/min) — `
        + `reply to ${groupId} suppressed`);
      return false;
    }

    try {
      this.sendTimestamps.push({ at: Date.now(), chatId: groupId });
      const sent = await this.sock.sendMessage(
        groupId,
        { text, mentions: toMentionJids(mentions) },
        quoteMessage ? { quoted: quoteMessage } : undefined
      );
      if (sent?.key?.id) this.ownMessageIds.add(sent.key.id);
      return true;
    } catch (error) {
      logger.error(`Failed to send reply: ${error.message}`);
      return false;
    }
  }

  /**
   * Send a poll into a direct chat.
   *
   * The poll's secret is generated here and handed back, because a vote can
   * only be read with it and Baileys does not keep it. The caller stores it.
   *
   * @param {{ chatId: string, name: string, options: string[] }} params
   * @returns {Promise<{ id: string, secret: Buffer }|null>} null if not sent
   */
  async sendPoll({ chatId, name, options }) {
    if (!this.connected) {
      logger.warn('Not connected — poll skipped');
      return null;
    }

    const limit = this.withinRateLimit(chatId);
    if (!limit.ok) {
      logger.error(`Send rate limit hit for ${limit.scope} (${limit.cap}/min) — `
        + `poll to ${chatId} suppressed`);
      return null;
    }

    try {
      this.sendTimestamps.push({ at: Date.now(), chatId });
      const secret = crypto.randomBytes(32);
      const sent = await this.sock.sendMessage(chatId, {
        poll: { name, values: options, selectableCount: 1, messageSecret: secret }
      });
      if (!sent?.key?.id) return null;
      this.ownMessageIds.add(sent.key.id);
      return { id: sent.key.id, secret };
    } catch (error) {
      logger.error(`Failed to send poll: ${error.message}`);
      return null;
    }
  }

  /**
   * Read which option a poll vote chose.
   *
   * The vote is encrypted against the poll creator's and the voter's JIDs, and
   * WhatsApp may use either the phone-number form or the LID form of each — a
   * LID-addressed chat usually means LIDs. The decryption is authenticated, so
   * trying each pairing is safe: only the right one decrypts at all.
   *
   * @param {{ chatId: string, senderPnJid?: string, senderJid?: string,
   *           pollVote: { pollId: string, encPayload: Uint8Array, encIv: Uint8Array } }} message
   * @param {{ secret: Buffer, options: string[] }} poll
   * @returns {number|null} the 1-based option chosen, or null (unreadable, or
   *   the vote was taken back)
   */
  readPollVote(message, poll) {
    const me = this.sock?.user || {};
    const creators = unique([me.id, me.lid]);
    const voters = unique([message.chatId, message.senderPnJid, message.senderJid]);

    for (const pollCreatorJid of creators) {
      for (const voterJid of voters) {
        let vote;
        try {
          vote = baileys.decryptPollVote(message.pollVote, {
            pollCreatorJid, voterJid, pollMsgId: message.pollVote.pollId, pollEncKey: poll.secret
          });
        } catch {
          continue;
        }

        const chosen = (vote.selectedOptions || []).map((h) => Buffer.from(h).toString('hex'));
        const index = poll.options.findIndex((option) =>
          chosen.includes(crypto.createHash('sha256').update(option).digest('hex')));
        return index === -1 ? null : index + 1;
      }
    }

    logger.warn(`Could not decrypt a poll vote from ${message.chatId} on poll `
      + `${message.pollVote.pollId}`);
    return null;
  }

  /**
   * Every group this number belongs to.
   * @returns {Promise<{id: string, name: string, participants: number}[]>}
   */
  async listGroups() {
    if (!this.connected) return [];
    const all = await this.sock.groupFetchAllParticipating();
    return Object.values(all).map((g) => ({
      id: g.id,
      name: g.subject,
      participants: g.participants?.length || 0
    }));
  }

  async disconnect() {
    this.stopping = true;
    this.stopWatchdog();
    if (this.sock) {
      try {
        this.sock.end();
      } catch {
        // Already gone.
      }
    }
    this.state = 'disconnected';
    logger.info('WhatsApp client stopped');
  }
}

/** Distinct, normalised JIDs, dropping blanks. */
function unique(jids) {
  return [...new Set(jids.filter(Boolean).map((jid) => baileys.jidNormalizedUser(jid)))];
}

module.exports = { WhatsAppClient, withinReplayWindow, soundsDeaf };
