/**
 * Loaded before every test file: tests never open a connection to a debugg.ai host,
 * and a real API key from the shell is only kept when the API URL is a local one.
 */
import net from 'node:net';

const isProd = (host: string) => /(^|\.)debugg\.ai\.?$/i.test(host);
const isLocal = (url = '') => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url);

if (!isLocal(process.env.DEBUGGAI_API_URL)) delete process.env.DEBUGGAI_API_KEY;

const proto = net.Socket.prototype as any;
if (!proto.__noProd) {
  const connect = proto.connect;
  proto.__noProd = true;
  proto.connect = function (this: net.Socket, ...args: any[]) {
    // net.createConnection passes its arguments on as one normalized array
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === 'object' && first !== null ? first.host : args[1];
    if (typeof host === 'string' && isProd(host)) {
      throw new Error(`tests must not connect to ${host}`);
    }
    return connect.apply(this, args);
  };
}
