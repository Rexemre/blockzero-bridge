/* Pepecoin address check for the wPEP page — browser port of pep-relayer/src/pep-address.ts and
 * PepBridge.isValidPepAddress (same rules: 25-byte base58check, leading "1" rejected, versions 56/22 on mainnet).
 * Synchronous SHA-256 so the check runs on every keystroke without async plumbing. */
(function (root) {
  "use strict";
  var ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  var VERSIONS = { main: { p2pkh: 56, p2sh: 22 }, test: { p2pkh: 113, p2sh: 196 } };

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  function sha256(bytes) {
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var len = bytes.length;
    var total = ((len + 9 + 63) >> 6) << 6;
    var m = new Uint8Array(total);
    m.set(bytes);
    m[len] = 0x80;
    var bits = len * 8;
    m[total - 4] = (bits >>> 24) & 255; m[total - 3] = (bits >>> 16) & 255;
    m[total - 2] = (bits >>> 8) & 255; m[total - 1] = bits & 255;
    var w = new Array(64);
    for (var off = 0; off < total; off += 64) {
      for (var i = 0; i < 16; i++) {
        w[i] = (m[off + i * 4] << 24) | (m[off + i * 4 + 1] << 16) | (m[off + i * 4 + 2] << 8) | m[off + i * 4 + 3];
      }
      for (i = 16; i < 64; i++) {
        var a0 = w[i - 15], a1 = w[i - 2];
        var s0 = ((a0 >>> 7) | (a0 << 25)) ^ ((a0 >>> 18) | (a0 << 14)) ^ (a0 >>> 3);
        var s1 = ((a1 >>> 17) | (a1 << 15)) ^ ((a1 >>> 19) | (a1 << 13)) ^ (a1 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (i = 0; i < 64; i++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
    }
    var out = new Uint8Array(32);
    for (i = 0; i < 8; i++) {
      out[i * 4] = (h[i] >>> 24) & 255; out[i * 4 + 1] = (h[i] >>> 16) & 255;
      out[i * 4 + 2] = (h[i] >>> 8) & 255; out[i * 4 + 3] = h[i] & 255;
    }
    return out;
  }

  /** Decode a 25-byte base58check payload; null if malformed. */
  function decode25(s) {
    if (typeof s !== "string" || s.length < 26 || s.length > 35) return null;
    if (s[0] === "1") return null; // a leading zero byte would be dropped (same rule on-chain)
    var acc = 0n;
    for (var i = 0; i < s.length; i++) {
      var d = ALPHABET.indexOf(s[i]);
      if (d < 0) return null;
      acc = acc * 58n + BigInt(d);
      if (acc >> 200n) return null;
    }
    var hex = acc.toString(16).padStart(50, "0");
    var bytes = new Uint8Array(25);
    for (i = 0; i < 25; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    var check = sha256(sha256(bytes.subarray(0, 21)));
    for (i = 0; i < 4; i++) if (check[i] !== bytes[21 + i]) return null;
    return { version: bytes[0] };
  }

  /** {valid, reason}: reason is a short user-facing hint when invalid. */
  function checkPepAddress(s, network) {
    var v = VERSIONS[network || "main"];
    var a = (s || "").trim();
    if (!a) return { valid: false, reason: "Enter your Pepecoin address." };
    if (/^0x/i.test(a)) return { valid: false, reason: "This is a BSC/Ethereum address. Enter a native Pepecoin address (starts with P)." };
    var d = decode25(a);
    if (!d && /^(1|3|bc1|bz1)/.test(a)) return { valid: false, reason: "This looks like a Bitcoin or Block Zero address. Use a Pepecoin address starting with P." };
    if (!d) return { valid: false, reason: "Not a valid Pepecoin address (typo or wrong checksum). Copy it from your Pepecoin wallet." };
    if (d.version !== v.p2pkh && d.version !== v.p2sh) {
      return { valid: false, reason: "This address belongs to another coin (e.g. Bitcoin or Dogecoin). Use a Pepecoin address starting with P." };
    }
    return { valid: true, reason: "" };
  }

  var api = { checkPepAddress: checkPepAddress, isValidPepAddress: function (s, n) { return checkPepAddress(s, n).valid; }, _sha256: sha256 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PepAddress = api;
})(typeof window !== "undefined" ? window : globalThis);
