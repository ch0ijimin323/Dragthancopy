import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/offscreen/paddle/engine.js';

// Fake onnxruntime: det marks two horizontal bands as text; rec emits text chosen per call.
function makeFakeOrt({ recOutputs, failRecOnce = false } = {}) {
  const calls = { create: 0, det: 0, rec: 0, released: 0, concurrent: 0, maxConcurrent: 0 };
  let recFailed = false;
  class Tensor {
    constructor(type, data, dims) {
      Object.assign(this, { type, data, dims });
    }
  }
  function detSession() {
    return {
      inputNames: ['x_det'],
      outputNames: ['sigmoid_out'],
      async run(feeds) {
        calls.det += 1;
        const t = feeds.x_det;
        assert.ok(t instanceof Tensor);
        const [, c, h, w] = t.dims;
        assert.equal(c, 3);
        assert.equal(t.data.length, 3 * h * w);
        const prob = new Float32Array(h * w);
        // Two text bands: rows [h*0.1, h*0.3) and [h*0.6, h*0.8), columns [w*0.1, w*0.9).
        for (const [a, b] of [[0.1, 0.3], [0.6, 0.8]]) {
          for (let y = Math.floor(h * a); y < Math.floor(h * b); y += 1) {
            for (let x = Math.floor(w * 0.1); x < Math.floor(w * 0.9); x += 1) prob[y * w + x] = 0.95;
          }
        }
        return { sigmoid_out: new Tensor('float32', prob, [1, 1, h, w]) };
      },
      async release() {
        calls.released += 1;
      },
    };
  }
  function recSession() {
    return {
      inputNames: ['x_rec'],
      outputNames: ['softmax_out'],
      async run(feeds) {
        calls.concurrent += 1;
        calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.concurrent);
        await new Promise((r) => setTimeout(r, 1));
        calls.concurrent -= 1;
        const t = feeds.x_rec;
        assert.equal(t.dims[2], 48);
        if (failRecOnce && !recFailed) {
          recFailed = true;
          throw new Error('boom');
        }
        const { seq, p } = recOutputs[calls.rec % recOutputs.length];
        calls.rec += 1;
        const C = 5; // blank, a, b, c, space  (dict = a,b,c)
        const probs = new Float32Array(seq.length * C);
        seq.forEach((cls, i) => {
          for (let c = 0; c < C; c += 1) probs[i * C + c] = c === cls ? p : (1 - p) / (C - 1);
        });
        return { softmax_out: new Tensor('float32', probs, [1, seq.length, C]) };
      },
      async release() {
        calls.released += 1;
      },
    };
  }
  const ort = {
    Tensor,
    InferenceSession: {
      async create(bytes) {
        calls.create += 1;
        assert.ok(bytes instanceof Uint8Array);
        return bytes[0] === 1 ? detSession() : recSession();
      },
    },
  };
  return { ort, calls };
}

const loaders = {
  loadModel: async (name) => new Uint8Array([name === 'det.onnx' ? 1 : 2]),
  loadText: async (name) => {
    assert.equal(name, 'dict.txt');
    return 'a\nb\nc\n';
  },
};

function whiteImage(w, h) {
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  return rgba;
}

test('engine: det -> rec -> groupLines, reading I/O names from the session', async () => {
  const { ort, calls } = makeFakeOrt({
    recOutputs: [
      { seq: [1, 0, 2, 4, 3], p: 0.9 }, // "ab c"
      { seq: [3, 3, 0, 3], p: 0.9 }, // "cc"
    ],
  });
  const engine = createEngine({ ort, ...loaders });
  const lines = await engine.recognize(whiteImage(200, 100), 200, 100);
  assert.equal(calls.create, 2);
  assert.equal(calls.det, 1);
  assert.equal(calls.rec, 2);
  assert.deepEqual(lines.map((l) => l.words.map((w) => w.text)), [['ab c'], ['cc']]);
  const b = lines[0].words[0].bbox;
  assert.ok(b.x0 >= 0 && b.x1 <= 200 && b.y0 >= 0 && b.y1 <= 100 && b.x1 > b.x0 && b.y1 > b.y0);
  assert.ok(lines[1].words[0].bbox.y0 > b.y1 - 1);
  // Sessions are reused.
  await engine.recognize(whiteImage(200, 100), 200, 100);
  assert.equal(calls.create, 2);
});

test('engine: drops low-confidence and empty results', async () => {
  const { ort } = makeFakeOrt({
    recOutputs: [
      { seq: [1, 2], p: 0.3 }, // low score
      { seq: [0, 0, 4], p: 0.9 }, // only a space -> empty after trim
    ],
  });
  const engine = createEngine({ ort, ...loaders });
  assert.deepEqual(await engine.recognize(whiteImage(200, 100), 200, 100), []);
});

test('engine: failure resets sessions and the next call recreates them', async () => {
  const { ort, calls } = makeFakeOrt({ recOutputs: [{ seq: [1], p: 0.9 }], failRecOnce: true });
  const engine = createEngine({ ort, ...loaders });
  await assert.rejects(engine.recognize(whiteImage(200, 100), 200, 100), /boom/);
  assert.equal(calls.released, 2);
  const lines = await engine.recognize(whiteImage(200, 100), 200, 100);
  assert.equal(calls.create, 4);
  assert.equal(lines.length, 2);
});

test('engine: init failure is retried on the next call', async () => {
  const { ort, calls } = makeFakeOrt({ recOutputs: [{ seq: [1], p: 0.9 }] });
  let fail = true;
  const engine = createEngine({
    ort,
    loadModel: async (name) => {
      if (fail) throw new Error('missing model');
      return loaders.loadModel(name);
    },
    loadText: loaders.loadText,
  });
  await assert.rejects(engine.recognize(whiteImage(50, 50), 50, 50), /missing model/);
  fail = false;
  await engine.recognize(whiteImage(50, 50), 50, 50);
  assert.equal(calls.create, 2);
});

test('engine: concurrent recognize calls never run sessions concurrently', async () => {
  const { ort, calls } = makeFakeOrt({ recOutputs: [{ seq: [1], p: 0.9 }] });
  const engine = createEngine({ ort, ...loaders });
  await Promise.all([1, 2, 3].map(() => engine.recognize(whiteImage(100, 60), 100, 60)));
  assert.equal(calls.maxConcurrent, 1);
  assert.equal(calls.create, 2);
});
