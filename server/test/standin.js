// A stand-in for the service: it does the real handshake, then the test sends what it likes and
// gets every message of the extension. For what the real service doesn't send, or not yet.
import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { PROTO, LABEL_SERVER, b64u, fromB64u, proof, deriveSessionKeys, SessionCipher } from '../src/protocol.js';

/**
 * @returns {{ url: string, key: Buffer, close: () => void, connected: Promise<object> }}
 *   connected: the first connection that finished the handshake (the test still has to send
 *   `welcome`): { send(message), next(matching, ms) }. next() gives the messages in order.
 */
export async function standIn({ key = randomBytes(32) } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  await once(wss, 'listening');
  let resolveConnected;
  const connected = new Promise((r) => { resolveConnected = r; });
  wss.on('connection', (ws) => {
    const inbox = [];
    let arrived = () => {};
    let cn;
    let sn;
    let cipher = null;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        inbox.push(cipher.open(data));
        arrived();
        return;
      }
      const m = JSON.parse(data.toString());
      if (m.t === 'hello') {
        cn = fromB64u(m.cn, 32);
        sn = randomBytes(32);
        ws.send(JSON.stringify({ t: 'challenge', proto: PROTO, sn: b64u(sn), sp: b64u(proof(key, LABEL_SERVER, cn, sn)) }));
      } else if (m.t === 'auth') {
        const { c2s, s2c } = deriveSessionKeys(key, cn, sn);
        cipher = new SessionCipher(s2c, c2s);
        resolveConnected({
          send: (obj) => ws.send(cipher.seal(obj)),
          async next(matching = () => true, ms = 5000) {
            const deadline = Date.now() + ms;
            for (;;) {
              const i = inbox.findIndex(matching);
              if (i >= 0) return inbox.splice(i, 1)[0];
              if (Date.now() >= deadline) throw new Error('no such message arrived in time');
              await Promise.race([new Promise((r) => { arrived = r; }), new Promise((r) => { setTimeout(r, deadline - Date.now()); })]);
            }
          },
        });
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${wss.address().port}/cctether`,
    key,
    connected,
    close() { for (const c of wss.clients) c.terminate(); wss.close(); },
  };
}
