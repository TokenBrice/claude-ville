import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as net from 'node:net';

function frameForClient(payload, opcode = 0x1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(body.length);
  for (let index = 0; index < body.length; index++) {
    masked[index] = body[index] ^ mask[index % 4];
  }

  let header;
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
  } else if (body.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

export class WsTestClient {
  constructor(port, timeoutMs) {
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.handshakeBuffer = Buffer.alloc(0);
    this.buffer = Buffer.alloc(0);
    this.handshakeComplete = false;
    this.messages = [];
    this.waiters = [];
    this.closedError = null;
  }

  async connect(hello = { type: 'hello', deltas: true, deltaVersion: 2 }) {
    const key = crypto.randomBytes(16).toString('base64');
    const statusCode = await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: this.port });
      this.socket = socket;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const fail = (error) => {
        this.fail(error);
        finish(error);
        socket.destroy();
      };
      const timer = setTimeout(() => {
        fail(new Error(`WebSocket upgrade timed out on port ${this.port}`));
      }, this.timeoutMs);

      socket.setNoDelay(true);
      socket.once('error', fail);
      socket.once('close', () => {
        const error = this.closedError || new Error('WebSocket closed');
        if (!this.closedError) this.closedError = error;
        if (!this.handshakeComplete) finish(error);
        else this.rejectWaiters(error);
      });
      socket.on('data', (chunk) => {
        try {
          if (!this.handshakeComplete) {
            this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
            const boundary = this.handshakeBuffer.indexOf('\r\n\r\n');
            if (boundary < 0) return;
            this.upgradeStatusLine = this.handshakeBuffer.subarray(0, boundary).toString('latin1').split('\r\n', 1)[0];
            const match = this.upgradeStatusLine.match(/^HTTP\/1\.1[ \t]+(\d{3})(?:[ \t]|$)/i);
            const receivedStatus = Number(match?.[1] || 0);
            if (receivedStatus !== 101) {
              fail(new Error(`WebSocket upgrade returned HTTP ${receivedStatus || 'unknown'}`));
              return;
            }
            this.handshakeComplete = true;
            this.buffer = this.handshakeBuffer.subarray(boundary + 4);
            this.handshakeBuffer = Buffer.alloc(0);
            this.consumeFrames();
            finish(null, receivedStatus);
            return;
          }
          this.buffer = Buffer.concat([this.buffer, chunk]);
          this.consumeFrames();
        } catch (error) {
          fail(error);
        }
      });
      socket.once('connect', () => {
        socket.write(
          `GET /ws HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${this.port}\r\n`
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Key: ${key}\r\n`
          + 'Sec-WebSocket-Version: 13\r\n'
          + `Origin: http://127.0.0.1:${this.port}\r\n`
          + '\r\n',
        );
      });
    });
    this.sendJson(hello);
    return statusCode;
  }

  fail(error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (!this.closedError) this.closedError = failure;
    this.rejectWaiters(failure);
  }

  rejectWaiters(error) {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  sendJson(value) {
    assert.ok(this.socket && !this.socket.destroyed, 'WebSocket is not connected');
    this.socket.write(frameForClient(JSON.stringify(value)));
  }

  consumeFrames() {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const extended = this.buffer.readBigUInt64BE(2);
        if (extended > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error('WebSocket frame is too large');
        }
        length = Number(extended);
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + length) return;
      let payloadOffset = offset;
      let mask = null;
      if (masked) {
        mask = this.buffer.subarray(payloadOffset, payloadOffset + 4);
        payloadOffset += 4;
      }
      const payload = Buffer.from(this.buffer.subarray(payloadOffset, payloadOffset + length));
      if (mask) {
        for (let index = 0; index < payload.length; index++) {
          payload[index] ^= mask[index % 4];
        }
      }
      this.buffer = this.buffer.subarray(payloadOffset + length);

      if (opcode === 0x1) {
        this.receiveMessage(JSON.parse(payload.toString('utf8')));
      } else if (opcode === 0x9) {
        this.socket.write(frameForClient(payload, 0xa));
      } else if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : null;
        this.fail(new Error(`WebSocket closed by server${code ? ` with code ${code}` : ''}`));
        return;
      } else if (opcode !== 0xa) {
        throw new Error(`Unsupported WebSocket opcode ${opcode}`);
      }
    }
  }

  receiveMessage(message) {
    for (let index = 0; index < this.waiters.length; index++) {
      const waiter = this.waiters[index];
      if (!waiter.predicate(message)) continue;
      this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    this.messages.push(message);
  }

  waitForMessage(predicate, timeout = this.timeoutMs) {
    for (let index = 0; index < this.messages.length; index++) {
      const message = this.messages[index];
      if (!predicate(message)) continue;
      this.messages.splice(index, 1);
      return Promise.resolve(message);
    }
    if (this.closedError) return Promise.reject(this.closedError);

    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for a WebSocket message after ${timeout}ms`));
        }, timeout),
      };
      this.waiters.push(waiter);
    });
  }

  close() {
    if (!this.socket || this.socket.destroyed) return;
    this.fail(new Error('WebSocket client closed'));
    try {
      this.socket.write(frameForClient(Buffer.from([0x03, 0xe8]), 0x8));
    } catch {
      // Child shutdown below also closes all WebSocket sockets.
    }
    this.socket.destroy();
  }
}
