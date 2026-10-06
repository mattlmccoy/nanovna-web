import assert from 'node:assert/strict';
import test from 'node:test';
import { NanoVNAConnection, assembleCurrentSweep, atLeastVersion, averageSweepSets, parseBandwidthResponse, parseShellCommands, segmentRanges, validateCalibrationSlot } from './nanovna.ts';

test('firmware comparison is lexicographic, not component-wise', () => {
  assert.equal(atLeastVersion('0.7.1', [0, 7, 1]), true);
  assert.equal(atLeastVersion('0.8.0', [0, 7, 1]), true);
  assert.equal(atLeastVersion('1.0.0', [0, 7, 1]), true);
  assert.equal(atLeastVersion('0.6.99', [0, 7, 1]), false);
  assert.equal(atLeastVersion('0.7.0', [0, 7, 1]), false);
});

test('firmware comparison tolerates labels around semantic versions', () => {
  assert.equal(atLeastVersion('NanoVNA-H firmware version 0.7.2', [0, 7, 1]), true);
  assert.equal(atLeastVersion('unknown', [0, 7, 1]), false);
});

test('segmented sweep matches NanoVNA Saver point and step semantics', () => {
  const ranges = segmentRanges(1e6, 51e6, 101, 10);
  assert.equal(ranges.length * 101, 1010);
  assert.deepEqual(ranges[0], { start: 1e6, stop: 5955400 });
  assert.deepEqual(ranges[1], { start: 6004954, stop: 10960354 });
  assert.equal(ranges[1].start - ranges[0].stop, 49554);
});

test('logarithmic segment endpoints follow equal ratios', () => {
  const ranges = segmentRanges(1e6, 1e9, 101, 3, true);
  assert.deepEqual(ranges, [{ start: 1e6, stop: 1e7 }, { start: 1e7, stop: 1e8 }, { start: 1e8, stop: 1e9 }]);
  assert.throws(() => segmentRanges(0, 1e9, 101, 3, true), /positive start/);
  assert.throws(() => segmentRanges(1, 2, 101, 10, true), /too narrow/);
});

test('shell capability parsing uses complete command tokens', () => {
  const commands = parseShellCommands(['Commands: scan cal save recall pause resume bandwidth']);
  assert.equal(commands.has('scan'), true);
  assert.equal(commands.has('cal'), true);
  assert.equal(commands.has('calibration'), false);
  assert.equal(commands.has('save'), true);
});

test('bandwidth responses distinguish direct hertz values from Dislord codes', () => {
  assert.deepEqual(parseBandwidthResponse(['bandwidth {100|1000|4000}']), { options: [100, 1000, 4000], method: 'direct' });
  const dislord = parseBandwidthResponse(['bandwidth 3 (1000 Hz)']);
  assert.equal(dislord.method, 'dislord');
  assert.equal(dislord.options.includes(10), true);
  assert.equal(dislord.options.includes(4000), true);
  assert.deepEqual(parseBandwidthResponse(['bandwidth']), { options: [], method: null });
});

test('calibration slots stay within the five-slot common firmware range', () => {
  assert.equal(validateCalibrationSlot(0), 0);
  assert.equal(validateCalibrationSlot(4), 4);
  assert.throws(() => validateCalibrationSlot(5), /0 through 4/);
  assert.throws(() => validateCalibrationSlot(1.5), /integer/);
});

test('current device buffers reject malformed rows and grid changes rather than mispairing data', () => {
  const frequencies = ['1000000', '2000000'];
  const s11 = ['0.1 0.2', '0.3 0.4'];
  const s21 = ['0.5 0.6', '0.7 0.8'];
  const points = assembleCurrentSweep(frequencies, s11, s21, frequencies);
  assert.equal(points.length, 2);
  assert.deepEqual(points[1].s21, { re: 0.7, im: 0.8 });
  assert.throws(() => assembleCurrentSweep(frequencies, ['bad row', '0.3 0.4'], s21, frequencies), /malformed/);
  assert.throws(() => assembleCurrentSweep(frequencies, s11, s21, ['1000000', '2100000']), /changed/);
  assert.throws(() => assembleCurrentSweep(['2000000', '1000000'], s11, s21, ['2000000', '1000000']), /strictly increasing/);
});

test('averaging and truncated averaging are deterministic and preserve the grid', () => {
  const make = (value: number) => [{ frequency: 1, s11: { re: value, im: 0 }, s21: { re: value * 2, im: 0 } }];
  assert.equal(averageSweepSets([make(1), make(2), make(3)])[0].s11.re, 2);
  assert.equal(averageSweepSets([make(1), make(2), make(100)], 1)[0].s11.re, 1.5);
  assert.throws(() => averageSweepSets([make(1), [{ ...make(2)[0], frequency: 2 }]]), /identical frequency grids/);
});

// Fake NanoVNA-D (DiSlord 1.2.x) shell, modeled on firmware main.c: the shell prints "ch> " before reading
// each line, echoes printable characters, prints "\r\n" on Enter, and prints "\r\nNanoVNA Shell\r\n" when the
// USB link becomes active. Bytes the device has emitted are coalesced into one read, as a USB host may deliver them.
class FakeShell {
  pending = '';
  input = '';
  lines: string[] = [];
  scans = 0;
  private wake: (() => void) | null = null;
  private readonly version: string;
  private readonly staleScan: boolean;
  constructor(bannerPending: boolean, version = '1.2.44', staleScan = false) {
    this.version = version;
    this.staleScan = staleScan;
    if (bannerPending) this.pending = '\r\nNanoVNA Shell\r\nch> ';
  }
  private execute(line: string): string {
    if (!line) return '';
    const [name, ...args] = line.split(' ');
    if (name === 'version') return `${this.version}\r\n`;
    if (name === 'help') return 'Commands: scan data frequencies cal version help pause resume bandwidth sweep save recall\r\n';
    if (name === 'cal') return 'load Es Er cal\'ed\r\n';
    if (name === 'scan') {
      const [start, stop, points, mask] = [Number(args[0]), Number(args[1]), Number(args[2]), Number.parseInt(args[3].slice(2), 2)];
      if (mask & 0b110) this.scans += 1;
      return Array.from({ length: points }, (_, index) => {
        const frequency = start + Math.floor(index * (stop - start) / (points - 1));
        const sample = this.staleScan && index > 0 ? 0.5 + index * 1e-3 : frequency / 1e9 + this.scans * 1e-7;
        return mask === 0b001 ? `${frequency} ` : `${sample} ${-sample} ${sample / 2} ${-sample / 2} `;
      }).join('\r\n') + '\r\n';
    }
    return '';
  }
  private flushInput() {
    let index: number;
    while ((index = this.input.indexOf('\r')) >= 0) {
      const line = this.input.slice(0, index);
      this.input = this.input.slice(index + 1);
      this.lines.push(line);
      this.pending += `${line}\r\n${this.execute(line)}ch> `;
    }
  }
  port() {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    return {
      readable: { getReader: () => ({
        read: async () => {
          while (!this.pending) {
            this.flushInput();
            if (!this.pending) await new Promise<void>((resolve) => { this.wake = resolve; });
          }
          const value = encoder.encode(this.pending);
          this.pending = '';
          return { value, done: false };
        },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      }) },
      writable: { getWriter: () => ({
        write: async (bytes: Uint8Array) => { this.input += decoder.decode(bytes); this.wake?.(); this.wake = null; },
        releaseLock: () => undefined,
      }) },
      open: async () => undefined,
      close: async () => undefined,
    };
  }
}

test('connect identifies firmware when the USB-connect shell banner leaves an extra prompt in the stream', async () => {
  const shell = new FakeShell(true);
  const connection = new NanoVNAConnection();
  const version = await connection.connect(shell.port());
  assert.equal(version, '1.2.44');
  assert.equal(connection.capabilities.scanMask, true);
  assert.equal(connection.calibration, 'load Es Er cal\'ed');
});

test('connect fails loudly when the firmware version cannot be identified', async () => {
  const connection = new NanoVNAConnection();
  await assert.rejects(connection.connect(new FakeShell(false, 'garbled').port()), /identify the NanoVNA firmware/);
});

test('sweeps refuse the sweep-then-data path, which reads a buffer the firmware never re-measured', async () => {
  const connection = new NanoVNAConnection();
  await connection.connect(new FakeShell(false, '0.1.0').port());
  await assert.rejects(connection.sweep(1e6, 2e6, 11), /scan/);
});

test('segmented sweeps reject a segment that replays the previous segment buffer', async () => {
  const connection = new NanoVNAConnection();
  await connection.connect(new FakeShell(false, '1.2.44', true).port());
  await assert.rejects(connection.sweep(10e6, 18e6, 101, 3), /stale/i);
});

test('segmented sweeps from a healthy shell return every fresh segment', async () => {
  const connection = new NanoVNAConnection();
  await connection.connect(new FakeShell(true).port());
  const result = await connection.sweep(10e6, 18e6, 101, 3);
  assert.equal(result.complete, true);
  assert.equal(result.points.length, 303);
});
