/**
 * Cast: put the globe on a TV and keep the phone as its remote. The pure part
 * (targets, TV-view addresses, room codes); castRuntime.js talks to the relay
 * (server/standalone/castRelay.js) and the Cast SDK.
 *
 * Ported from Sound Atlas's "Play on a TV" (kvnloo/fframestudio
 * web/src/music-atlas/cast.js). Three routes, in the order the menu lists them:
 * - Samsung TV (Smart View): the server launches the GEV TV app over the LAN
 *   (tools/gev-tv), which opens the TV view and reports in its room.
 * - Google Cast (Chromecast, Google TV, Nest Hub): the Cast SDK starts the
 *   public DashCast receiver, which opens the TV view with a fresh room.
 *   Chrome only offers Google Cast on secure (https) pages.
 * - AirPlay: a web page can AirPlay a <video>, never a WebGL canvas, so the
 *   globe goes to an AirPlay TV only by mirroring the whole screen.
 */

export const ROOM_PATTERN = /^[a-z0-9]{6}$/;
export const DASHCAST_APP_ID = '84912283';
export const DASHCAST_NAMESPACE = 'urn:x-cast:com.madmod.dashcast';
export const CAST_SDK_URL =
  'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const ROOM_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/** A fresh six-character room code. */
export function newRoomCode(random = globalThis.crypto) {
  const bytes = random.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => ROOM_ALPHABET[byte & 31]).join('');
}

/**
 * The TV view this page is, if any: `?tv=samsung|cast|1&room=<code>&name=…`.
 * @param {string} search location.search
 * @returns {{ kind: string, room: string|null, name: string } | null}
 */
export function parseTvMode(search) {
  const params = new URLSearchParams(search);
  const kind = params.get('tv');
  if (kind == null) return null;
  const room = (params.get('room') ?? '').toLowerCase();
  return {
    kind: kind || '1',
    room: ROOM_PATTERN.test(room) ? room : null,
    name: params.get('name') || (kind === 'cast' ? 'Cast screen' : 'TV'),
  };
}

/**
 * The address a TV opens: the TV origin (the server's LAN address), the TV
 * query and the phone's current view as the share hash.
 */
export function tvViewUrl({ origin, kind, room, name, hash = '' }) {
  const url = new URL('/', origin);
  url.search = new URLSearchParams({ tv: kind, room, name }).toString();
  url.hash = hash ? String(hash).replace(/^#/, '') : '';
  return url.href;
}
